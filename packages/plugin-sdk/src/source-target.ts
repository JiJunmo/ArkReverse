import { z } from "zod";
import { issueSummary } from "./manifest.js";
import { PluginError } from "./errors.js";

export const SourceRangeSchema = z
  .strictObject({
    start: z.number().int().nonnegative(),
    end: z.number().int().nonnegative(),
  })
  .refine(range => range.end >= range.start, {
    message: "range end must be greater than or equal to start",
    path: ["end"],
  });

export const SourceTargetSchema = z.strictObject({
  projectId: z.string().min(1),
  snapshotId: z.string().min(1),
  artifactId: z.string().min(1),
  entityKey: z.string().min(1),
  pc: z.number().int().nonnegative().optional(),
  sourceId: z.string().min(1).optional(),
  range: SourceRangeSchema.optional(),
});

export type SourceRange = z.infer<typeof SourceRangeSchema>;
export type SourceTarget = z.infer<typeof SourceTargetSchema>;

export function parseSourceTarget(input: unknown): SourceTarget {
  const result = SourceTargetSchema.safeParse(input);
  if (!result.success) {
    throw new PluginError("INVALID_ARGUMENT", "SourceTarget is invalid", {
      details: { issues: issueSummary(result.error) },
      cause: result.error,
    });
  }
  return result.data;
}
