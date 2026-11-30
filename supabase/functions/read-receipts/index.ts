// Disabled: receipts are read on the phone for free (PaddleOCR, web/js/ocr-worker.js). No API key is used.
Deno.serve(() => new Response(JSON.stringify({ error: 'disabled' }), { status: 410, headers: { 'Content-Type': 'application/json' } }));
