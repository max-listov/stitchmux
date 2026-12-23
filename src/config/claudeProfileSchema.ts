import { z } from 'zod';

export const ProfileNameSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/);
export const ProfileDirectorySchema = z.string().startsWith('/').max(4096);
/** What a person calls the profile; unlike its name it is only shown, never typed into a command. */
export const ProfileLabelSchema = z.string().trim().min(1).max(64);

/** The login an agent uses by itself, without a directory of its own. */
export const STOCK_PROFILE = 'default';

/**
 * The Claude profiles of a machine by name: the one place that says what they are. A directory alone
 * is enough; `directory: null` gives a name to the login Claude uses by itself.
 */
export const ClaudeProfilesSchema = z
  .record(
    ProfileNameSchema,
    z.union([
      ProfileDirectorySchema,
      z.strictObject({
        directory: ProfileDirectorySchema.nullable(),
        label: ProfileLabelSchema.optional(),
      }),
    ]),
  )
  .superRefine((profiles, context) => {
    const directories = Object.entries(profiles).map(
      ([name, entry]) =>
        [name, typeof entry === 'string' ? entry : entry.directory] as const,
    );
    if (directories.filter(([, directory]) => directory === null).length > 1)
      context.addIssue({
        code: 'custom',
        message: 'Only one profile can have no directory',
      });
    if (
      directories.some(
        ([name, directory]) => name === STOCK_PROFILE && directory !== null,
      )
    )
      context.addIssue({
        code: 'custom',
        message: `The profile ${STOCK_PROFILE} is the login Claude uses by itself and has no directory`,
      });
  });
export type ClaudeProfiles = z.infer<typeof ClaudeProfilesSchema>;

export interface ClaudeProfileEntry {
  name: string;
  /** Null for the login Claude uses by itself. */
  directory: string | null;
  label: string | null;
}

/** Every Claude profile of the machine, the login Claude uses by itself first. */
export function claudeProfileEntries(m: {
  claudeProfiles?: ClaudeProfiles | undefined;
}): ClaudeProfileEntry[] {
  const named = Object.entries(m.claudeProfiles ?? {}).map(([name, entry]) =>
    typeof entry === 'string'
      ? { name, directory: entry, label: null }
      : { name, directory: entry.directory, label: entry.label ?? null },
  );
  const stock = named.find((profile) => profile.directory === null) ?? {
    name: STOCK_PROFILE,
    directory: null,
    label: null,
  };
  return [stock, ...named.filter((profile) => profile !== stock)];
}

/** The list as `machine.json` holds it. A login that was given neither a name nor a label is left out. */
export function claudeProfilesOf(entries: readonly ClaudeProfileEntry[]): ClaudeProfiles {
  return Object.fromEntries(
    entries
      .filter(
        ({ name, directory, label }) =>
          directory !== null || name !== STOCK_PROFILE || label !== null,
      )
      .map(({ name, directory, label }) => [
        name,
        directory !== null && label === null
          ? directory
          : { directory, ...(label === null ? {} : { label }) },
      ]),
  );
}

/**
 * The name a profile is kept and granted under. The login Claude uses by itself is always `default`
 * there, so giving it a name moves no session and takes no permission away.
 */
export function keptProfileName(
  m: { claudeProfiles?: ClaudeProfiles | undefined },
  agent: string,
  name: string,
): string {
  return agent === 'claude' && claudeProfileEntries(m)[0]?.name === name
    ? STOCK_PROFILE
    : name;
}

const accountDigest = z
  .string()
  .regex(/^[a-f0-9]{64}$/)
  .optional();

/**
 * The profile a session is registered with: its directory and the account that was signed in there.
 * `name` is the one it was chosen by. What it is called now is asked of the machine by the directory.
 */
export const ClaudeProfileBindingSchema = z.discriminatedUnion('source', [
  z.strictObject({
    source: z.literal('default'),
    name: z.literal(STOCK_PROFILE),
    configDir: z.null(),
    accountDigest,
  }),
  z.strictObject({
    source: z.literal('machine'),
    name: ProfileNameSchema,
    configDir: ProfileDirectorySchema,
    accountDigest,
  }),
]);
export type ClaudeProfileBinding = z.infer<typeof ClaudeProfileBindingSchema>;
