import type { Field } from './storage';

export type Incoming = Partial<Record<Field, string>>;
type Values = Record<Field, string>;

export function importDraft(values: Values, incoming: Incoming) {
  const available = Object.keys(incoming) as Field[];
  return { incoming, available, selected: available.filter((field) => !values[field]) };
}

export function applyDraft(values: Values, draft: ReturnType<typeof importDraft>): Values {
  const result = { ...values };
  for (const field of draft.selected) {
    const value = draft.incoming[field];
    if (value) result[field] = value;
  }
  return result;
}
