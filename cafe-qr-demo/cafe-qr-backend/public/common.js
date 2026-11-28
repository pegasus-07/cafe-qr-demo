// Tiny helpers shared by the customer app and the staff dashboard. No innerHTML anywhere: text is always inserted as text.
export const h = (tag, props, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k === 'style') e.style.cssText = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (v === true) e.setAttribute(k, '');
    else e.setAttribute(k, v);
  }
  for (const c of kids.flat(9)) {
    if (c == null || c === false) continue;
    e.append(c.nodeType ? c : document.createTextNode(String(c)));
  }
  return e;
};

export class ApiError extends Error {
  constructor(status, code, message, details) { super(message); this.status = status; this.code = code; this.details = details; }
}

export async function api(method, path, body, token) {
  let res;
  try {
    res = await fetch(path, {
      method,
      headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new ApiError(0, 'network', 'No connection');
  }
  let json = {};
  try { json = await res.json(); } catch {}
  if (!res.ok) throw new ApiError(res.status, json.error?.code || 'error', json.error?.message || 'Something went wrong', json.error?.details);
  return json;
}

export const rs = (n) => 'Rs. ' + Number(n).toLocaleString('en-PK');
export const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
};
export const clock = (ms) => new Date(ms).toLocaleTimeString('en-PK', { hour: '2-digit', minute: '2-digit', hour12: true });
