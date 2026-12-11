import {
  readClientImportWorkbook,
  type WorkbookOptions
} from "./client-import-workbook.service";

import {
  mapClientImportWorkbook,
  planMappedClientImport,
  type ApprovedWorkbookMapping
} from "./client-import-mapping.service";

import {
  registerClientImport,
  ClientImportManifestError
} from "./client-import-manifest.service";

import type {
  ImportPlanOptions
} from "./client-import-plan.service";

type Principal = Parameters<typeof registerClientImport>[0];

export type ApprovedWorkbookRegistration = {
  bytes: Uint8Array;
  workbook: WorkbookOptions;
  mapping: ApprovedWorkbookMapping;
  policy: ImportPlanOptions;
  expectedPlanSha256: string;
};

export async function registerApprovedWorkbook(
  principal: Principal,
  input: ApprovedWorkbookRegistration
) {
  if (
    typeof input.expectedPlanSha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(input.expectedPlanSha256)
  ) {
    throw new ClientImportManifestError(
      "INVALID_INPUT",
      "Approved plan fingerprint required"
    );
  }

  const snapshot = structuredClone(input);

  const source = await readClientImportWorkbook(
    snapshot.bytes,
    {
      ...snapshot.workbook,
      expectedSourceSha256: snapshot.mapping.sourceSha256
    }
  );

  const mapped = mapClientImportWorkbook(
    source,
    snapshot.mapping
  );

  const {plan, exclusions} = planMappedClientImport(
    source,
    snapshot.mapping,
    snapshot.policy
  );

  if (plan.planSha256 !== snapshot.expectedPlanSha256) {
    throw new ClientImportManifestError(
      "CONFLICT",
      "Workbook mapping differs from approved plan"
    );
  }

  const registration = await registerClientImport(
    principal,
    mapped.request,
    {
      maxRowsPerBatch: snapshot.policy.maxRowsPerBatch,
      expectedPlanSha256: snapshot.expectedPlanSha256
    }
  );

  return {
    registration,
    exclusions
  };
}