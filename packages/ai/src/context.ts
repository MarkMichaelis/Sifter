import { z } from "zod";

/**
 * A small per-deployment description included with every request, so the AI
 * knows the person's own accounts, organizations and common senders. It is
 * configuration, never committed with real names.
 */
export const DeploymentContext = z
  .object({
    accounts: z
      .array(z.object({ address: z.string().min(3).max(320), organization: z.string().max(100).optional() }).strict())
      .max(50)
      .optional(),
    organizations: z
      .array(z.object({ name: z.string().min(1).max(100), domains: z.array(z.string().min(1).max(253)).max(20) }).strict())
      .max(50)
      .optional(),
    commonSenders: z
      .array(
        z
          .object({
            name: z.string().min(1).max(100),
            address: z.string().max(320).optional(),
            domain: z.string().max(253).optional(),
            listId: z.string().max(300).optional(),
          })
          .strict(),
      )
      .max(200)
      .optional(),
    notes: z.string().max(2000).optional(),
  })
  .strict();
export type DeploymentContext = z.infer<typeof DeploymentContext>;

/** The most the context may add to each request, as JSON. */
export const MAX_CONTEXT_BYTES = 8 * 1024;

export function parseDeploymentContext(value: unknown): DeploymentContext {
  const context = DeploymentContext.parse(value);
  const size = Buffer.byteLength(JSON.stringify(context), "utf8");
  if (size > MAX_CONTEXT_BYTES) {
    throw new Error(`The deployment context is ${size} bytes; it may be at most 8 KB.`);
  }
  return context;
}
