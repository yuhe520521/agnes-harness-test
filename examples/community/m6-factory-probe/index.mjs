export const main = {
  async apply(ctx) {
    ctx.tools.register({ name: 'm6_probe', description: 'm6 probe', parameters: { type: 'object', properties: {} }, execute: async () => ({ content: [{ type: 'text', text: 'ok' }] }) })
  }
}
