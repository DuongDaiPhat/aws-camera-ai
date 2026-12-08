/**
 * Shared k6 Summary Exporter (Gate 5 — Performance Test).
 *
 * Outputs a concise console report (p50, p90, p95, p99, RPS, error rate, thresholds)
 * and optionally writes a sanitized JSON summary to `K6_SUMMARY_OUT` (e.g.
 * `artifacts/perf/01-auth-household-summary.json`) with zero tokens/credentials.
 */

function formatMetric(value, suffix = '') {
  if (typeof value !== 'number' || Number.isNaN(value)) return 'n/a';
  return `${value.toFixed(2)}${suffix}`;
}

function extractMetrics(data) {
  const duration = (data.metrics.http_req_duration && data.metrics.http_req_duration.values) || {};
  const reqs = (data.metrics.http_reqs && data.metrics.http_reqs.values) || {};
  const failed = (data.metrics.http_req_failed && data.metrics.http_req_failed.values) || {};
  const checks = (data.metrics.checks && data.metrics.checks.values) || {};
  const vusMax = (data.metrics.vus_max && data.metrics.vus_max.values) || {};

  const thresholds = {};
  for (const [name, metric] of Object.entries(data.metrics || {})) {
    if (metric && metric.thresholds) {
      thresholds[name] = metric.thresholds;
    }
  }

  return {
    requests: reqs.count || 0,
    rps: reqs.rate || 0,
    vusMax: vusMax.value || vusMax.max || 0,
    httpReqFailedRate: failed.rate || 0,
    checksPassRate: checks.rate || 0,
    latencyMs: {
      avg: duration.avg ?? null,
      min: duration.min ?? null,
      p50: duration.med ?? duration['p(50)'] ?? null,
      p90: duration['p(90)'] ?? null,
      p95: duration['p(95)'] ?? null,
      p99: duration['p(99)'] ?? null,
      max: duration.max ?? null,
    },
    thresholds,
  };
}

export function createSummaryHandler({ suiteId, scriptName }) {
  return function handleSummary(data) {
    const summary = extractMetrics(data);
    const outPath = __ENV.K6_SUMMARY_OUT || '';

    const lines = [
      '',
      `=== k6 Summary: ${suiteId} (${scriptName}) ===`,
      `Mode       : ${__ENV.K6_MODE || __ENV.PERF_MODE || 'staging'}`,
      `Target     : ${__ENV.BASE_URL || 'https://argusai-staging.duckdns.org/api/v1'}`,
      `Requests   : ${summary.requests} (${formatMetric(summary.rps, ' req/s')}) | Max VUs: ${summary.vusMax}`,
      `Error Rate : ${formatMetric(summary.httpReqFailedRate * 100, '%')} | Checks Pass: ${formatMetric(summary.checksPassRate * 100, '%')}`,
      `Latency    : avg=${formatMetric(summary.latencyMs.avg, 'ms')} p50=${formatMetric(summary.latencyMs.p50, 'ms')} p90=${formatMetric(summary.latencyMs.p90, 'ms')} p95=${formatMetric(summary.latencyMs.p95, 'ms')} p99=${formatMetric(summary.latencyMs.p99, 'ms')} max=${formatMetric(summary.latencyMs.max, 'ms')}`,
      '========================================================',
      '',
    ];

    const outputs = {
      stdout: lines.join('\n'),
    };

    if (outPath) {
      const safePayload = {
        suiteId,
        scriptName,
        mode: __ENV.K6_MODE || __ENV.PERF_MODE || 'staging',
        baseUrl: __ENV.BASE_URL || 'https://argusai-staging.duckdns.org/api/v1',
        generatedAt: new Date().toISOString(),
        summary,
      };
      outputs[outPath] = JSON.stringify(safePayload, null, 2);
    }

    return outputs;
  };
}
