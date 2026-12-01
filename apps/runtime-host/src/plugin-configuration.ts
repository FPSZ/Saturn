import { z } from 'zod';

export function configurationTable<T extends z.ZodType>(key: z.ZodType<string>, value: T) {
  // Parse own entries so a TOML key such as __proto__ is preserved as data.
  return z.preprocess(
    (input) => {
      if (input && typeof input === 'object') {
        const prototype: unknown = Object.getPrototypeOf(input);
        if (prototype === null || prototype === Object.prototype) return Object.entries(input);
      }
    },
    z
      .array(z.tuple([key, value]))
      .transform((entries) => Object.fromEntries(entries) as Record<string, z.output<T>>),
  );
}

type PluginConfigValue =
  | string
  | number
  | boolean
  | PluginConfigValue[]
  | { [key: string]: PluginConfigValue };

const pluginConfigValue: z.ZodType<PluginConfigValue> = z.lazy(() =>
  z.union([z.string(), z.number(), z.boolean(), z.array(pluginConfigValue), pluginConfigSchema]),
);

export const pluginConfigSchema = configurationTable(z.string(), pluginConfigValue);
export const pluginIdSchema = z
  .string()
  .min(1)
  .max(200)
  .refine((value) => value === value.trim());
export const pluginEntrySchema = z.string().refine((value) => Boolean(value.trim()) && !value.includes('\0'));
