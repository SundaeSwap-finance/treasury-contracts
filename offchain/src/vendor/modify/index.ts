import {
  AssetId,
  Ed25519KeyHashHex,
  Hash28ByteBase16,
  PlutusData,
  Script,
  Slot,
  toHex,
  TransactionUnspentOutput,
} from "@blaze-cardano/core";
import * as Data from "@blaze-cardano/data";
import {
  TxBuilder,
  Value,
  type Blaze,
  type Provider,
  type Wallet,
} from "@blaze-cardano/sdk";

import {
  VendorDatum,
  VendorSpendRedeemer,
} from "../../generated-types/contracts.js";
import {
  attachScriptRef,
  contractsValueToCoreValue,
  loadConfigsAndScripts,
  rewardAccountFromScript,
  TConfigsOrScripts,
} from "../../shared/index.js";

// The contract requires the validity range to end before the vendor expiration,
// so the upper bound (even an explicit one) is capped to it, minus a small safety margin of slots.
function getValidityWindow<P extends Provider, W extends Wallet>(
  blaze: Blaze<P, W>,
  expiration: bigint,
  now: Date,
  validFromSlot?: number,
  validUntilSlot?: number,
): { from: Slot; until: Slot } {
  const from = validFromSlot ?? blaze.provider.unixToSlot(now.valueOf());
  const until = Math.min(
    validUntilSlot ??
      blaze.provider.unixToSlot(now.valueOf() + 36 * 60 * 60 * 1000),
    blaze.provider.unixToSlot(Number(expiration)) - 30,
  );
  if (from >= until) {
    throw new Error(
      "Invalid validity window: it must start before it ends, and end before the vendor expiration.",
    );
  }
  return { from: Slot(Math.floor(from)), until: Slot(Math.floor(until)) };
}

export interface IAdditionalScript {
  script: Script | Hash28ByteBase16;
  redeemer: PlutusData;
}

async function withAdditionalScripts<P extends Provider, W extends Wallet>(
  tx: TxBuilder,
  blaze: Blaze<P, W>,
  additionalScripts: IAdditionalScript[] = [],
): Promise<TxBuilder> {
  for (const { script, redeemer } of additionalScripts) {
    const refInput = await blaze.provider.resolveScriptRef(script);
    if (!refInput) {
      throw new Error(
        `Could not find one of the additional scripts provided on-chain: ${script instanceof Script ? script.hash() : script}. Please publish the script and try again.`,
      );
    }
    tx = tx
      .addReferenceInput(refInput)
      .addWithdrawal(
        rewardAccountFromScript(
          refInput.output().scriptRef()!,
          blaze.provider.network,
        ),
        0n,
        redeemer,
      );
  }
  return tx;
}

export interface IModifyArgs<P extends Provider, W extends Wallet> {
  configsOrScripts: TConfigsOrScripts;
  blaze: Blaze<P, W>;
  now: Date;
  validFromSlot?: number;
  validUntilSlot?: number;
  input: TransactionUnspentOutput;
  new_vendor: VendorDatum;
  signers: Ed25519KeyHashHex[];
  additionalScripts?: IAdditionalScript[];
}

export async function modify<P extends Provider, W extends Wallet>({
  configsOrScripts,
  blaze,
  now,
  validFromSlot,
  validUntilSlot,
  input,
  new_vendor,
  signers,
  additionalScripts,
}: IModifyArgs<P, W>): Promise<TxBuilder> {
  const { configs, scripts } = loadConfigsAndScripts(blaze, configsOrScripts);
  const { scriptAddress: treasuryScriptAddress } = scripts.treasuryScript;
  const { scriptAddress: vendorScriptAddress } = scripts.vendorScript;
  const registryInput = await blaze.provider.getUnspentOutputByNFT(
    AssetId(configs.vendor.registry_token + toHex(Buffer.from("REGISTRY"))),
  );
  const { from, until } = getValidityWindow(
    blaze,
    configs.vendor.expiration,
    now,
    validFromSlot,
    validUntilSlot,
  );
  let tx = blaze
    .newTransaction()
    .addReferenceInput(registryInput)
    .setValidFrom(from)
    .setValidUntil(until)
    .addInput(input, Data.serialize(VendorSpendRedeemer, "Modify"));
  tx = await attachScriptRef(tx, scripts.vendorScript, blaze);
  for (const signer of signers) {
    tx = tx.addRequiredSigner(signer);
  }
  tx = await withAdditionalScripts(tx, blaze, additionalScripts);

  let vendorOutput = Value.zero();
  for (const payout of new_vendor.payouts) {
    vendorOutput = Value.merge(
      vendorOutput,
      contractsValueToCoreValue(payout.value),
    );
  }
  const remainder = Value.merge(
    input.output().amount(),
    Value.negate(vendorOutput),
  );
  // Payouts that exceed the input in any asset would leave a negative remainder
  if (
    remainder.coin() < 0n ||
    [...(remainder.multiasset()?.values() ?? [])].some((q) => q < 0n)
  ) {
    throw new Error(
      "Total payouts exceed the funds on the vendor UTxO. Reduce one or more payout amounts.",
    );
  }

  tx = tx.lockAssets(
    vendorScriptAddress,
    vendorOutput,
    Data.serialize(VendorDatum, new_vendor),
  );
  if (!Value.empty(remainder)) {
    tx = tx.lockAssets(treasuryScriptAddress, remainder, Data.Void());
  }
  return tx;
}

export interface ICancelArgs<P extends Provider, W extends Wallet> {
  configsOrScripts: TConfigsOrScripts;
  blaze: Blaze<P, W>;
  now: Date;
  validFromSlot?: number;
  validUntilSlot?: number;
  input: TransactionUnspentOutput;
  signers: Ed25519KeyHashHex[];
  additionalScripts?: IAdditionalScript[];
}

export async function cancel<P extends Provider, W extends Wallet>({
  configsOrScripts,
  blaze,
  now,
  validFromSlot,
  validUntilSlot,
  input,
  signers,
  additionalScripts,
}: ICancelArgs<P, W>): Promise<TxBuilder> {
  const { configs, scripts } = loadConfigsAndScripts(blaze, configsOrScripts);
  const { scriptAddress: treasuryScriptAddress } = scripts.treasuryScript;
  const registryInput = await blaze.provider.getUnspentOutputByNFT(
    AssetId(configs.vendor.registry_token + toHex(Buffer.from("REGISTRY"))),
  );
  const { from, until } = getValidityWindow(
    blaze,
    configs.vendor.expiration,
    now,
    validFromSlot,
    validUntilSlot,
  );
  let tx = blaze
    .newTransaction()
    .addReferenceInput(registryInput)
    .setValidFrom(from)
    .setValidUntil(until)
    .addInput(input, Data.serialize(VendorSpendRedeemer, "Modify"));
  tx = await attachScriptRef(tx, scripts.vendorScript, blaze);

  for (const signer of signers) {
    tx = tx.addRequiredSigner(signer);
  }
  tx = await withAdditionalScripts(tx, blaze, additionalScripts);

  tx = tx.lockAssets(
    treasuryScriptAddress,
    input.output().amount(),
    Data.Void(),
  );

  return tx;
}
