/**
 * CF DeepSeek Proxy
 * 
 * Cloudflare Worker that acts as an OpenAI-compatible API proxy for DeepSeek.
 * Supports model name mapping, API key validation, streaming, and error handling.
 * 
 * Deploy: paste this file into Cloudflare Dashboard > Workers & Pages > Create Worker
 *         or use wrangler CLI: `wrangler deploy`
 */

// ============================================================
// Configuration – override via wrangler.toml env vars
// ============================================================

// Default upstream: DeepSeek API (OpenAI-compatible)
const DEFAULT_UPSTREAM_URL = 'https://api.deepseek.com/v1';

// ============================================================
// Model name mapping
// MClaw sends fixed model names → map to actual DeepSeek models
// ============================================================
const DEFAULT_MODEL_MAP = {
  // MClaw default model
  'respond-with-actual-model-identity': 'deepseek-chat',
  
  // Deprecated names → current equivalents (as of 2026/07/24)
  'deepseek-chat':     'deepseek-v4-flash',
  'deepseek-reasoner': 'deepseek-v4-pro',
  
  // Legacy aliases
  'deepseek-coder':    'deepseek-v4-flash',
};

// ============================================================
// Allowed models list (returned by /v1/models)
// ============================================================
const SUPPORTED_MODELS = [
  { id: 'deepseek-v4-flash', object: 'model', created: 1742438400, owned_by: 'deepseek' },
  { id: 'deepseek-v4-pro',   object: 'model', created: 1742438400, owned_by: 'deepseek' },
  { id: 'deepseek-chat',     object: 'model', created: 1742438400, owned_by: 'deepseek' },
  { id: 'deepseek-reasoner', object: 'model', created: 1742438400, owned_by: 'deepseek' },
];

// ============================================================
// Helper: Resolve model name through mapping chain
// ============================================================
function resolveModel(model, modelMap) {
  if (!model) return 'deepseek-chat';
  
  // Follow the mapping chain (e.g., respond-with-actual-model-identity → deepseek-chat → deepseek-v4-flash)
  let resolved = model;
  const seen = new Set();
  while (modelMap[resolved] && !seen.has(resolved)) {
    seen.add(resolved);
    resolved = modelMap[resolved];
  }
  return resolved;
}

// ============================================================
// Helper: Validate API key
// ============================================================
function validateAuth(request, authToken) {
  if (!authToken) return true; // No auth configured – allow all
  
  const authHeader = request.headers.get('Authorization');
  if (!authHeader) return false;
  
  // Support: "Bearer <token>" or just "<token>"
  const token = authHeader.startsWith('Bearer ')
    ? authHeader.slice(7)
    : authHeader;
  
  return token === authToken;
}

// ============================================================
// Helper: Build CORS headers
// ============================================================
function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
  };
}

// ============================================================
// Helper: Error response
// ============================================================
function errorResponse(status, message, type = 'api_error') {
  return new Response(JSON.stringify({
    error: {
      message,
      type,
      param: null,
      code: status,
    },
  }), {
    status,
    headers: {
      'Content-Type': 'application/json',
      ...corsHeaders(),
    },
  });
}

// ============================================================
// Helper: Forward streaming response (SSE)
// ============================================================
async function handleStreaming(upstreamResponse) {
  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  
  // Pipe upstream SSE to response, preserving the format
  const reader = upstreamResponse.body.getReader();
  
  (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          await writer.close();
          break;
        }
        // Forward SSE chunks as-is
        await writer.write(encoder.encode(decoder.decode(value, { stream: true })));
      }
    } catch (err) {
      // If upstream disconnects mid-stream, write a final chunk
      try {
        await writer.write(encoder.encode('data: [DONE]\n\n'));
        await writer.close();
      } catch (_) { /* ignore */ }
    }
  })();
  
  return new Response(readable, {
    status: upstreamResponse.status,
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      ...corsHeaders(),
    },
  });
}

// ============================================================
// Main request handler
// ============================================================
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const cors = corsHeaders();
    
    // Configuration from environment
    const upstreamUrl = env.UPSTREAM_URL || DEFAULT_UPSTREAM_URL;
    const authToken = env.AUTH_TOKEN || '';
    
    // Parse model map from env (JSON string) or use default
    let modelMap = DEFAULT_MODEL_MAP;
    if (env.MODEL_MAP) {
      try {
        modelMap = { ...modelMap, ...JSON.parse(env.MODEL_MAP) };
      } catch (_) { /* ignore invalid JSON, use default */ }
    }
    
    // ============================================================
    // CORS preflight
    // ============================================================
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors });
    }
    
    // ============================================================
    // Health check
    // ============================================================
    if (url.pathname === '/health' && request.method === 'GET') {
      return new Response(JSON.stringify({
        status: 'ok',
        upstream: upstreamUrl,
        timestamp: new Date().toISOString(),
      }), {
        headers: { 'Content-Type': 'application/json', ...cors },
      });
    }
    
    // ============================================================
    // List models
    // ============================================================
    if (url.pathname === '/v1/models' && request.method === 'GET') {
      return new Response(JSON.stringify({
        object: 'list',
        data: SUPPORTED_MODELS,
      }), {
        headers: { 'Content-Type': 'application/json', ...cors },
      });
    }
    
    // ============================================================
    // POST /v1/chat/completions – main endpoint
    // ============================================================
    if (url.pathname === '/v1/chat/completions' && request.method === 'POST') {
      
      // 1. Auth check
      if (!validateAuth(request, authToken)) {
        return errorResponse(401, 'Invalid API key. Set the Authorization header to: Bearer <your-key>', 'authentication_error');
      }
      
      // 2. Parse request body
      let body;
      try {
        body = await request.json();
      } catch (_) {
        return errorResponse(400, 'Invalid JSON in request body.', 'invalid_request_error');
      }
      
      if (!body.messages || !Array.isArray(body.messages) || body.messages.length === 0) {
        return errorResponse(400, 'messages field is required and must be a non-empty array.', 'invalid_request_error');
      }
      
      // 3. Resolve model name
      const originalModel = body.model || 'deepseek-chat';
      const resolvedModel = resolveModel(originalModel, modelMap);
      
      // Log the mapping (visible in CF Workers logs)
      if (originalModel !== resolvedModel) {
        console.log(`Model mapping: "${originalModel}" → "${resolvedModel}"`);
      }
      
      // 4. Build upstream request
      const upstreamBody = {
        ...body,
        model: resolvedModel,
      };
      
      const isStream = body.stream === true;
      
      // 5. Forward to DeepSeek
      let upstreamResponse;
      try {
        upstreamResponse = await fetch(`${upstreamUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${env.DEEPSEEK_API_KEY || ''}`,
          },
          body: JSON.stringify(upstreamBody),
          signal: AbortSignal.timeout(120000), // 2 min timeout
        });
      } catch (err) {
        if (err.name === 'TimeoutError') {
          return errorResponse(504, 'Upstream API timed out after 120 seconds.', 'timeout_error');
        }
        return errorResponse(502, `Upstream connection failed: ${err.message}`, 'upstream_error');
      }
      
      // 6. Handle upstream errors
      if (!upstreamResponse.ok) {
        let errorText;
        try {
          errorText = await upstreamResponse.text();
          // Try to parse DeepSeek's error response
          const errorJson = JSON.parse(errorText);
          errorText = errorJson.error?.message || errorText;
        } catch (_) { /* keep raw text */ }
        
        return errorResponse(
          upstreamResponse.status,
          `DeepSeek API error (${upstreamResponse.status}): ${errorText}`,
          'upstream_error'
        );
      }
      
      // 7. Return response (streaming or passthrough)
      if (isStream) {
        return handleStreaming(upstreamResponse);
      }
      
      // Non-streaming: return JSON as-is
      const responseData = await upstreamResponse.json();
      return new Response(JSON.stringify(responseData), {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          ...cors,
        },
      });
    }
    
    // ============================================================
    // 404 for everything else
    // ============================================================
    return errorResponse(404, `Not found: ${request.method} ${url.pathname}`, 'not_found');
  },
};
