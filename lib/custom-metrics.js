const METRIC_VALUE = /^\d[\d,.]*\s*[KMB]?%?$/i;

export function mergeCustomMetrics(previous, incoming, allowedKeys) {
  const merged = {};
  for (const key of allowedKeys) {
    const oldValue = previous?.[key];
    if (typeof oldValue === 'string' && METRIC_VALUE.test(oldValue.trim())) {
      merged[key] = oldValue.trim().slice(0, 40);
    }
    const newValue = incoming?.[key];
    if (typeof newValue === 'string' && METRIC_VALUE.test(newValue.trim())) {
      merged[key] = newValue.trim().slice(0, 40);
    }
  }
  return merged;
}
