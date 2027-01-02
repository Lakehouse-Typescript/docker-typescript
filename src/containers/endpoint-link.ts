import { ImageEngineError } from '../images/errors.js';

export function parseEndpointLink(value: string): Readonly<{ reference: string; alias: string }> {
  if (value === '') {throw new ImageEngineError(400, 'empty string specified for links');}
  const parts = value.split(':');
  if (parts.length > 2) {throw new ImageEngineError(400, 'bad format for links: ' + value);}
  if (parts.length === 1) {return { reference: value, alias: value };}
  const reference = parts[0] ?? '';
  const rawAlias = parts[1] ?? '';
  if (reference.startsWith('/')) {
    return { reference: reference.slice(1), alias: rawAlias.split('/').at(-1) ?? '' };
  }
  return { reference, alias: rawAlias };
}
