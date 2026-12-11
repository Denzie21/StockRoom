import { Router, type Response } from "express";

import { env } from "../config/env";

import {
  requireAuth,
  getAuthContext
} from "../middleware/auth.middleware";

import {
  getClientImportStatus,
  ClientImportManifestError
} from "../services/client-import-manifest.service";

import {
  createProductionImportQueue
} from "../queues/client-import-production.queue";

export const clientImportRoutes = Router();

type Principal = {
  companyId: string;
  actorId: string;
};

function principal(res: Response): Principal {
  const { user } = getAuthContext(res);

  return {
    companyId: user.companyId,
    actorId: user.id
  };
}

function manifestId(value: unknown): string {
  if (
    typeof value !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
  ) {
    throw new ClientImportManifestError(
      "INVALID_INPUT",
      "Invalid manifest identifier"
    );
  }

  return value;
}

function batchIndex(value: unknown): number {
  if (
    typeof value !== "string" ||
    !/^(0|[1-9]\d{0,14})$/.test(value)
  ) {
    throw new ClientImportManifestError(
      "INVALID_INPUT",
      "Invalid batch index"
    );
  }

  const index = Number(value);

  if (!Number.isSafeInteger(index)) {
    throw new ClientImportManifestError(
      "INVALID_INPUT",
      "Invalid batch index"
    );
  }

  return index;
}

function fail(error: unknown, res: Response): void {
  if (error instanceof ClientImportManifestError) {
    const statuses = {
      INVALID_INPUT: 400,
      FORBIDDEN: 403,
      NOT_FOUND: 404,
      CONFLICT: 409
    } as const;

    const messages = {
      INVALID_INPUT: "Invalid import request",
      FORBIDDEN: "Administrator access required",
      NOT_FOUND: "Import manifest not found",
      CONFLICT: "Import request conflicts with manifest state"
    } as const;

    res.status(statuses[error.code]).json({
      error: messages[error.code],
      code: error.code
    });

    return;
  }

  console.error("Import management request failed");

  res.status(500).json({
    error: "Internal server error"
  });
}

clientImportRoutes.use(requireAuth);

clientImportRoutes.get(
  "/:manifestId",
  async (req, res): Promise<void> => {
    try {
      const actor = principal(res);

      const id = manifestId(req.params.manifestId);

      const state = await getClientImportStatus(
        actor,
        id
      );

      res.status(200).json({
        import: state
      });

    } catch (error) {
      fail(error, res);
    }
  }
);

clientImportRoutes.post(
  "/:manifestId/batches/:index/enqueue",
  async (req, res): Promise<void> => {
    try {
      const actor = principal(res);

      const id = manifestId(req.params.manifestId);

      const index = batchIndex(req.params.index);

      // All execution identifiers come from
      // authentication and validated route parameters.
      const body = req.body;

      if (
        body !== undefined &&
        (
          body === null ||
          typeof body !== "object" ||
          Array.isArray(body) ||
          Object.keys(body).length !== 0
        )
      ) {
        throw new ClientImportManifestError(
          "INVALID_INPUT",
          "Unexpected execution payload"
        );
      }

      // Check administrator, company and site access
      // before evaluating production availability.
      const state = await getClientImportStatus(
        actor,
        id
      );

      if (index >= state.totalBatches) {
        throw new ClientImportManifestError(
          "INVALID_INPUT",
          "Invalid batch index"
        );
      }

      if (index > state.completedBatches) {
        throw new ClientImportManifestError(
          "CONFLICT",
          "Earlier batch must commit first"
        );
      }

      if (
        env.NODE_ENV !== "production" ||
        process.env.CLIENT_IMPORT_ENABLED !== "true"
      ) {
        res.status(503).json({
          error: "Production inventory execution is disabled",
          code: "IMPORT_DISABLED"
        });

        return;
      }

      const queue = await createProductionImportQueue();

      let jobId: string;

      try {
        jobId = await queue.enqueue(
          actor,
          id,
          index
        );
      } finally {
        try {
          await queue.close();
        } catch {
          console.error(
            "Import queue connection cleanup failed"
          );
        }
      }

      res.status(202).json({
        jobId,
        manifestId: id,
        batchIndex: index,
        status: "QUEUED"
      });

    } catch (error) {
      fail(error, res);
    }
  }
);