const PRESETS = {
  exact: () => ({
    externalRef: `erp-exact-${Date.now().toString().slice(-4)}`,
    rawPayload: [
      'Vendor: Acme Cloud Services',
      `Invoice #: INV-2026-${Math.floor(100 + Math.random() * 900)}`,
      'PO #: PO-2026-1001',
      'Total: $750.00',
    ].join('\n'),
  }),
  mismatch: () => ({
    externalRef: `erp-mismatch-${Date.now().toString().slice(-4)}`,
    rawPayload: [
      'Vendor: Acme Cloud Services',
      `Invoice #: INV-2026-${Math.floor(100 + Math.random() * 900)}`,
      'PO #: PO-2026-1001',
      'Total: $920.00',
    ].join('\n'),
  }),
  unknown: () => ({
    externalRef: `erp-unknown-${Date.now().toString().slice(-4)}`,
    rawPayload: [
      'Vendor: Shadow Consulting LLC',
      `Invoice #: INV-2026-${Math.floor(100 + Math.random() * 900)}`,
      'Total: $640.00',
    ].join('\n'),
  }),
};

const els = {
  healthPill: document.getElementById('health-pill'),
  healthText: document.getElementById('health-text'),
  refreshBtn: document.getElementById('refresh-btn'),
  mTotal: document.getElementById('m-total'),
  mCompleted: document.getElementById('m-completed'),
  mPending: document.getElementById('m-pending'),
  mCost: document.getElementById('m-cost'),
  mConfidence: document.getElementById('m-confidence'),
  form: document.getElementById('invoice-form'),
  invoiceFile: document.getElementById('invoice-file'),
  dropzone: document.getElementById('dropzone'),
  fileLabel: document.getElementById('file-label'),
  clearFileBtn: document.getElementById('clear-file-btn'),
  externalRef: document.getElementById('external-ref'),
  rawPayload: document.getElementById('raw-payload'),
  payloadError: document.getElementById('payload-error'),
  submitBtn: document.getElementById('submit-btn'),
  submitStatus: document.getElementById('submit-status'),
  hitlCountBadge: document.getElementById('hitl-count-badge'),
  hitlList: document.getElementById('hitl-list'),
  runsTbody: document.getElementById('runs-tbody'),
  decisionDialog: document.getElementById('decision-dialog'),
  decisionSummary: document.getElementById('decision-summary'),
  decisionForm: document.getElementById('decision-form'),
  reviewerNotes: document.getElementById('reviewer-notes'),
  traceDialog: document.getElementById('trace-dialog'),
  traceContent: document.getElementById('trace-content'),
};

let activeReviewRunId = null;
let pollTimer = null;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function statusBadge(status) {
  const map = {
    posted: ['badge-emerald', 'Posted'],
    completed: ['badge-emerald', 'Completed'],
    awaiting_approval: ['badge-amber', 'Awaiting Approval'],
    queued: ['badge-blue', 'Queued'],
    running: ['badge-blue', 'Running'],
    processing: ['badge-blue', 'Processing'],
    pending: ['badge-neutral', 'Pending'],
    rejected: ['badge-rose', 'Rejected'],
    failed: ['badge-rose', 'Failed'],
    budget_exceeded: ['badge-rose', 'Budget Exceeded'],
  };
  const [cls, label] = map[status] ?? ['badge-neutral', status || 'Unknown'];
  return el('span', `badge ${cls}`, label);
}

function formatMoney(amount, currency = 'USD') {
  if (amount === null || amount === undefined) return '—';
  const num = Number(amount);
  if (Number.isNaN(num)) return '—';
  return `${currency} ${num.toFixed(2)}`;
}

async function fetchJson(url, options) {
  const res = await fetch(url, options);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

async function loadHealth() {
  try {
    const data = await fetchJson('/health');
    els.healthPill.className = 'health-pill healthy';
    els.healthText.textContent = `Postgres: ${data.postgres} • Redis: ${data.redis}`;
  } catch {
    els.healthPill.className = 'health-pill degraded';
    els.healthText.textContent = 'Services degraded';
  }
}

async function loadMetrics() {
  const m = await fetchJson('/api/metrics');
  els.mTotal.textContent = String(m.totalRuns);
  els.mCompleted.textContent = String(m.completedRuns);
  els.mPending.textContent = String(m.awaitingApprovalRuns);
  els.mCost.textContent = `${m.totalTokens.toLocaleString()} tok / $${m.totalCostUsd.toFixed(4)}`;
  els.mConfidence.textContent =
    m.avgConfidence !== null ? `${Math.round(m.avgConfidence * 100)}%` : '—';
}

async function loadApprovals() {
  const { pendingApprovals } = await fetchJson('/api/approvals/pending');
  els.hitlCountBadge.textContent = `${pendingApprovals.length} pending`;
  els.hitlList.replaceChildren();

  if (pendingApprovals.length === 0) {
    els.hitlList.appendChild(
      el(
        'div',
        'empty-state',
        'No runs awaiting approval. Invoices with mismatches or high-risk vendors pause here.'
      )
    );
    return;
  }

  for (const item of pendingApprovals) {
    const card = el('article', 'hitl-card');

    const top = el('div', 'hitl-top');
    const left = el('div');
    left.appendChild(
      el('div', 'hitl-title', `${item.vendor_name || 'Unknown Vendor'} • ${formatMoney(item.total_amount, item.currency)}`)
    );
    left.appendChild(
      el(
        'div',
        'hitl-meta',
        `Invoice: ${item.invoice_number || '—'}  |  PO: ${item.po_number || 'None'}  |  Confidence: ${
          item.confidence_score ? `${Math.round(Number(item.confidence_score) * 100)}%` : '—'
        }`
      )
    );
    top.appendChild(left);

    const reviewBtn = el('button', 'btn btn-primary btn-sm', 'Review');
    reviewBtn.type = 'button';
    reviewBtn.addEventListener('click', () => openDecisionModal(item));
    top.appendChild(reviewBtn);

    card.appendChild(top);
    card.appendChild(el('p', 'hitl-reason', item.recommendation || 'Manual review required.'));

    const discrepancies = Array.isArray(item.discrepancies) ? item.discrepancies : [];
    if (discrepancies.length > 0) {
      const tags = el('div', 'discrepancy-tags');
      for (const d of discrepancies) {
        const cls = d.severity === 'critical' || d.severity === 'high' ? 'badge-rose' : 'badge-amber';
        tags.appendChild(el('span', `badge ${cls}`, d.code));
      }
      card.appendChild(tags);
    }

    els.hitlList.appendChild(card);
  }
}

async function loadInvoices() {
  const { invoices } = await fetchJson('/api/invoices');
  els.runsTbody.replaceChildren();

  if (invoices.length === 0) {
    const tr = el('tr');
    const td = el('td', 'empty-cell', 'No invoices submitted yet. Try one of the presets above.');
    td.colSpan = 8;
    tr.appendChild(td);
    els.runsTbody.appendChild(tr);
    return false;
  }

  let hasActive = false;

  for (const inv of invoices) {
    const status = inv.run_status || inv.invoice_status;
    if (status === 'queued' || status === 'running' || status === 'processing') {
      hasActive = true;
    }

    const tr = el('tr');
    tr.addEventListener('click', () => openTraceModal(inv.invoice_id));

    const th = el('th', null, inv.invoice_number || inv.invoice_id.slice(0, 8));
    th.scope = 'row';
    tr.appendChild(th);

    tr.appendChild(el('td', null, inv.vendor_name || 'Pending extraction'));
    tr.appendChild(el('td', 'mono', inv.po_number || '—'));
    tr.appendChild(el('td', 'mono', formatMoney(inv.total_amount, inv.currency || 'USD')));

    const statusTd = el('td');
    statusTd.appendChild(statusBadge(inv.invoice_status === 'posted' ? 'posted' : status));
    tr.appendChild(statusTd);

    tr.appendChild(
      el('td', 'mono', inv.current_step !== null ? `${inv.current_step}/${inv.max_steps}` : '—')
    );
    tr.appendChild(
      el(
        'td',
        'mono',
        inv.tokens_used !== null
          ? `${inv.tokens_used} / $${Number(inv.cost_usd || 0).toFixed(4)}`
          : '—'
      )
    );

    const actionTd = el('td');
    const inspectBtn = el('button', 'btn btn-secondary btn-sm', 'Trace');
    inspectBtn.type = 'button';
    inspectBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      openTraceModal(inv.invoice_id);
    });
    actionTd.appendChild(inspectBtn);
    tr.appendChild(actionTd);

    els.runsTbody.appendChild(tr);
  }

  return hasActive;
}

async function refreshAll() {
  try {
    const [, , , hasActive] = await Promise.all([
      loadHealth(),
      loadMetrics(),
      loadApprovals(),
      loadInvoices(),
    ]);

    if (hasActive && !pollTimer) {
      pollTimer = setInterval(refreshAll, 2500);
    } else if (!hasActive && pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  } catch (err) {
    console.error('Refresh error:', err);
  }
}

function updateFileSelection(file) {
  if (file) {
    const kb = Math.max(1, Math.round(file.size / 1024));
    els.fileLabel.textContent = `Selected: ${file.name} (${kb} KB)`;
    els.dropzone.classList.add('has-file');
    els.clearFileBtn.hidden = false;
    els.rawPayload.setCustomValidity('');
    els.rawPayload.removeAttribute('aria-invalid');
    els.payloadError.textContent = '';
  } else {
    els.invoiceFile.value = '';
    els.fileLabel.textContent = 'Drop a PDF/image here or click to browse (max 5 MB)';
    els.dropzone.classList.remove('has-file');
    els.clearFileBtn.hidden = true;
  }
}

els.invoiceFile.addEventListener('change', () => {
  updateFileSelection(els.invoiceFile.files?.[0] || null);
});

els.clearFileBtn.addEventListener('click', () => {
  updateFileSelection(null);
});

['dragenter', 'dragover'].forEach((evt) => {
  els.dropzone.addEventListener(evt, (e) => {
    e.preventDefault();
    els.dropzone.classList.add('dragover');
  });
});

['dragleave', 'drop'].forEach((evt) => {
  els.dropzone.addEventListener(evt, (e) => {
    e.preventDefault();
    els.dropzone.classList.remove('dragover');
  });
});

els.dropzone.addEventListener('drop', (e) => {
  const file = e.dataTransfer?.files?.[0];
  if (file) {
    const dt = new DataTransfer();
    dt.items.add(file);
    els.invoiceFile.files = dt.files;
    updateFileSelection(file);
  }
});

function validatePayloadField() {
  if (els.invoiceFile.files?.[0]) {
    els.rawPayload.setCustomValidity('');
    els.rawPayload.removeAttribute('aria-invalid');
    els.payloadError.textContent = '';
    return true;
  }
  const value = els.rawPayload.value.trim();
  if (!value) {
    els.rawPayload.setCustomValidity('Please upload a file, enter an invoice payload, or pick a preset.');
    els.rawPayload.setAttribute('aria-invalid', 'true');
    els.payloadError.textContent = 'Please upload a file, enter an invoice payload, or pick a preset.';
    return false;
  }
  els.rawPayload.setCustomValidity('');
  els.rawPayload.removeAttribute('aria-invalid');
  els.payloadError.textContent = '';
  return true;
}

els.rawPayload.addEventListener('blur', () => {
  if (els.rawPayload.value.length > 0) {
    validatePayloadField();
  }
});

els.rawPayload.addEventListener('input', () => {
  els.rawPayload.setCustomValidity('');
  els.rawPayload.removeAttribute('aria-invalid');
  els.payloadError.textContent = '';
});

document.querySelectorAll('[data-preset]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const key = btn.getAttribute('data-preset');
    const preset = PRESETS[key]?.();
    if (!preset) return;
    updateFileSelection(null);
    els.externalRef.value = preset.externalRef;
    els.rawPayload.value = preset.rawPayload;
    validatePayloadField();
  });
});

els.form.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!validatePayloadField()) {
    els.rawPayload.focus();
    return;
  }

  els.submitBtn.disabled = true;
  els.submitStatus.textContent = 'Uploading & queueing reconciliation job…';

  try {
    const selectedFile = els.invoiceFile.files?.[0];
    let res;

    if (selectedFile) {
      const formData = new FormData();
      formData.append('file', selectedFile);
      if (els.externalRef.value.trim()) {
        formData.append('externalRef', els.externalRef.value.trim());
      }
      res = await fetchJson('/api/invoices/upload', {
        method: 'POST',
        body: formData,
      });
      updateFileSelection(null);
    } else {
      const payload = {
        externalRef: els.externalRef.value.trim() || undefined,
        rawPayload: els.rawPayload.value.trim(),
      };
      res = await fetchJson('/api/invoices', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
    }

    els.submitStatus.textContent = `Queued run ${res.runId.slice(0, 8)}…${
      res.parseMethod ? ` (${res.parseMethod})` : ''
    }`;
    await refreshAll();
  } catch (err) {
    els.submitStatus.textContent = err.message;
  } finally {
    els.submitBtn.disabled = false;
  }
});

function openDecisionModal(item) {
  activeReviewRunId = item.run_id;
  els.reviewerNotes.value = '';
  els.decisionSummary.replaceChildren();

  els.decisionSummary.appendChild(
    el('div', null, `${item.vendor_name || 'Unknown Vendor'} — ${formatMoney(item.total_amount, item.currency)}`)
  );
  els.decisionSummary.appendChild(
    el('div', 'hitl-meta', `Invoice ${item.invoice_number || '—'} • PO ${item.po_number || 'None'}`)
  );
  els.decisionSummary.appendChild(el('p', 'hitl-reason', item.recommendation || ''));

  const discrepancies = Array.isArray(item.discrepancies) ? item.discrepancies : [];
  for (const d of discrepancies) {
    els.decisionSummary.appendChild(el('div', 'hint', `• [${d.code}] ${d.message}`));
  }

  els.decisionDialog.showModal();
}

els.decisionDialog.addEventListener('close', async () => {
  const decision = els.decisionDialog.returnValue;
  els.decisionDialog.returnValue = '';

  if ((decision !== 'approve' && decision !== 'reject') || !activeReviewRunId) {
    activeReviewRunId = null;
    return;
  }

  const runId = activeReviewRunId;
  activeReviewRunId = null;

  try {
    await fetchJson(`/api/runs/${runId}/decision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        decision,
        notes: els.reviewerNotes.value.trim() || undefined,
      }),
    });
    await refreshAll();
  } catch (err) {
    alert(`Failed to submit decision: ${err.message}`);
  }
});

async function openTraceModal(invoiceId) {
  els.traceContent.replaceChildren(el('div', 'hint', 'Loading execution trace…'));
  els.traceDialog.showModal();

  try {
    const data = await fetchJson(`/api/invoices/${invoiceId}`);
    els.traceContent.replaceChildren();

    const headerCard = el('div', 'dialog-summary');
    headerCard.appendChild(
      el(
        'div',
        null,
        `Invoice: ${data.invoice.invoice_number || data.invoice.id} • Status: ${data.invoice.status}`
      )
    );
    if (data.ledgerEntry) {
      headerCard.appendChild(
        el(
          'div',
          'hitl-meta',
          `Ledger Entry ${data.ledgerEntry.id} posted for ${formatMoney(
            data.ledgerEntry.amount,
            data.ledgerEntry.currency
          )}`
        )
      );
    }
    els.traceContent.appendChild(headerCard);

    if (data.steps.length === 0) {
      els.traceContent.appendChild(el('div', 'empty-state', 'No steps recorded yet.'));
      return;
    }

    for (const step of data.steps) {
      const box = el('div', 'trace-step');
      const head = el('div', 'trace-step-head');
      head.appendChild(el('span', null, `Step ${step.step_number}: ${step.node_name}`));
      head.appendChild(
        el('span', 'hitl-meta', `${step.tool_name || ''} • ${step.latency_ms}ms • ${step.tokens_used} tok`)
      );
      box.appendChild(head);

      const pre = el('pre', 'trace-json', JSON.stringify(step.output_json, null, 2));
      box.appendChild(pre);
      els.traceContent.appendChild(box);
    }
  } catch (err) {
    els.traceContent.replaceChildren(el('div', 'error-text', err.message));
  }
}

document.querySelectorAll('[data-close-dialog]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const id = btn.getAttribute('data-close-dialog');
    const dialog = document.getElementById(id);
    if (dialog && dialog.open) {
      dialog.close('');
    }
  });
});

// Progressive enhancement fallback for browsers lacking <dialog closedby="any">
if (!('closedBy' in HTMLDialogElement.prototype)) {
  const outside = (e, dialog) => {
    const r = dialog.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  for (const dialog of document.querySelectorAll('dialog[closedby="any"]')) {
    let pressedOutside = false;
    dialog.addEventListener('pointerdown', (e) => {
      pressedOutside = outside(e, dialog);
    });
    dialog.addEventListener('pointerup', (e) => {
      if (pressedOutside && outside(e, dialog)) dialog.close('');
    });
  }
}

els.refreshBtn.addEventListener('click', refreshAll);
refreshAll();
