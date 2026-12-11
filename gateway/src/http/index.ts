export default {
  fetch(request: Request): Response {
    if (new URL(request.url).pathname !== '/v1/health') {
      return new Response(null, { status: 404 });
    }
    if (request.method !== 'GET') {
      return new Response(null, { status: 405, headers: { Allow: 'GET' } });
    }
    return Response.json({ ok: true }, { headers: { 'Cache-Control': 'no-store' } });
  },
} satisfies ExportedHandler;
