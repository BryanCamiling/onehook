import { randomBytes, randomUUID } from 'node:crypto';

export const newId = () => randomUUID();
export const newToken = () => randomBytes(24).toString('base64url');
