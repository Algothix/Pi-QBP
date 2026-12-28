// Pi-QBP REST API Client

async function request(url, options = {}) {
  const res = await fetch(url, options);
  const contentType = res.headers.get('content-type') || '';
  let data;
  if (contentType.includes('application/json')) {
    data = await res.json();
  } else {
    const text = await res.text();
    try {
      data = JSON.parse(text);
    } catch {
      data = { message: text };
    }
  }
  if (!res.ok) {
    const msg = data?.error || data?.detail || data?.message || `HTTP ${res.status} (${res.statusText})`;
    const err = new Error(msg);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

export const api = {
  getHealth() {
    return request('/api/health');
  },

  getDashboard() {
    return request('/api/dashboard');
  },

  uploadFiles(formData) {
    return request('/api/upload', {
      method: 'POST',
      body: formData,
    });
  },

  getDatasets() {
    return request('/api/datasets');
  },

  selectDatasetSheet(datasetId, sheetName) {
    return request(`/api/datasets/${encodeURIComponent(datasetId)}/sheet`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sheet: sheetName, sheetName }),
    });
  },

  runPipeline(payload) {
    return request('/api/pipeline/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  },

  getReviewRecords(category = '') {
    const q = category ? `?category=${encodeURIComponent(category)}` : '';
    return request(`/api/review${q}`);
  },

  submitReviewAction(recordId, payload) {
    return request(`/api/review/${encodeURIComponent(recordId)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  },

  exportRecords(payload) {
    return request('/api/export', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  },

  getSettings() {
    return request('/api/settings');
  },
};
