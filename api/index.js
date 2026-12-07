// Vercel entry point. Every route is rewritten here by vercel.json.
import { waitUntil, getDeadline } from '@vercel/functions';
import { createWebHandler } from '../src/web.js';

const handler = createWebHandler({ waitUntil, getDeadline });

export default {
  fetch: handler,
};
