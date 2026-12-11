export function setupSystemDiagnosticsRoutes(app, diagnostics) {
  const base = '/protoclaw/system-diagnostics';
  app.get(`${base}/resources`, (_req, res) => {
    res.set('Cache-Control', 'no-store').json(diagnostics.snapshot());
  });
  app.get(`${base}/history`, async (_req, res) => {
    res.set('Cache-Control', 'no-store').json(await diagnostics.history());
  });
  app.get(`${base}/self-check`, (_req, res) => {
    res.set('Cache-Control', 'no-store').json(diagnostics.selfCheck());
  });
}
