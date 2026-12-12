import { z } from 'zod';

const point = z.tuple([z.number().finite(), z.number().finite()]);
const ring = z.array(point).min(4).superRefine((corners, context) => {
  if (corners.length < 4) return;
  const first = corners[0], last = corners.at(-1)!;
  if (first[0] !== last[0] || first[1] !== last[1]) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: 'Outline polygon must be closed' });
  }
});
const digest = z.string().regex(/^[0-9a-f]{64}$/);

export const mcadManifestSchema = z.object({
  schema: z.literal('fabric-ecad-mcad/v1'),
  units: z.literal('mm'),
  boardThickness: z.number().finite().positive(),
  outlinePolygon: ring,
  otherOutlineRings: z.array(ring),
  outlineCurveApproximation: z.string().min(1),
  mountingHoles: z.array(z.object({
    reference: z.string(),
    centerMm: point,
    shape: z.enum(['round', 'slot']),
    drillMm: z.tuple([z.number().finite().positive(), z.number().finite().positive()]),
    plated: z.boolean(),
  }).strict()),
  origin: z.object({
    method: z.literal('explicit-board-coordinate'),
    boardXY: point,
    stepXAxis: z.literal('board-positive-x'),
    stepYAxis: z.literal('board-negative-y'),
    stepZAxis: z.literal('toward-board-top'),
    stepZZero: z.literal('bottom-board-body-face'),
  }).strict(),
  missing3DModels: z.array(z.object({
    reference: z.string(),
    model: z.string().min(1),
    diagnostic: z.enum(['model-root-unavailable', 'model-file-missing']),
  }).strict()),
  snapshotManifestSha256: digest,
  toolchain: z.literal('kicad-cli/10.0.7'),
  step: z.object({
    name: z.literal('board.step'),
    bytes: z.number().int().positive(),
    sha256: digest,
  }).strict(),
}).strict();
