// Local stand-in for the Cloudflare runtime pieces the Worker uses (dev and tests only).
export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
