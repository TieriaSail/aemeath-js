// Only for SDK projections and parsed JSON, never for caller objects.
// A library may install a serializer even after the SDK was initialized.
export function projectionJSON(value: object): string {
  if (!('toJSON' in Object.prototype) && !('toJSON' in Array.prototype)) {
    return JSON.stringify(value);
  }
  return JSON.stringify(copy(value));
}

function copy(value: unknown): unknown {
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    const items: unknown[] = [];
    Object.defineProperty(items, 'toJSON', { value: undefined });
    for (let i = 0; i < value.length; i++) items.push(copy(value[i]));
    return items;
  }
  const fields: Record<string, unknown> = Object.create(null);
  for (const key of Object.keys(value)) fields[key] = copy((value as Record<string, unknown>)[key]);
  return fields;
}
