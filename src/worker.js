// OSSA & VEGA — API del panel: usuarios (admin / asesor), sesiones, registros y exportación CSV.
// Todo lo que no sea /api/* se sirve como sitio estático (env.ASSETS).

const SESION_MS = 12 * 60 * 60 * 1000; // 12 horas
const PBKDF2_ITER = 100000;            // máximo soportado en Workers
const FONDO_PCT = 40;

const enc = new TextEncoder();

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
  });
}

function hex(buf) {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function randHex(bytes) {
  const a = new Uint8Array(bytes);
  crypto.getRandomValues(a);
  return hex(a);
}

async function hashPassword(password, saltHex) {
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const salt = Uint8Array.from(saltHex.match(/../g).map((h) => parseInt(h, 16)));
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations: PBKDF2_ITER, hash: 'SHA-256' }, key, 256);
  return hex(bits);
}

function iguales(a, b) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

function leerCookie(request, nombre) {
  const c = request.headers.get('cookie') || '';
  const m = c.match(new RegExp('(?:^|; )' + nombre + '=([^;]+)'));
  return m ? m[1] : null;
}

function cookieSesion(token, maxAgeSeg) {
  return `sid=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAgeSeg}`;
}

async function usuarioActual(env, request) {
  const token = leerCookie(request, 'sid');
  if (!token) return null;
  const row = await env.DB.prepare(
    'SELECT u.id, u.email, u.nombre, u.rol, u.activo, s.expira FROM sesiones s JOIN usuarios u ON u.id = s.usuario_id WHERE s.token = ?'
  ).bind(token).first();
  if (!row || row.expira < Date.now() || !row.activo) return null;
  return row;
}

async function leerJson(request) {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

async function crearUsuario(env, body, rolPorDefecto) {
  const email = String(body.email || '').trim().toLowerCase();
  const nombre = String(body.nombre || '').trim();
  const password = String(body.password || '');
  const rol = body.rol || rolPorDefecto;
  if (!EMAIL_RE.test(email)) return json({ error: 'Correo no válido.' }, 400);
  if (!nombre) return json({ error: 'Escriba el nombre.' }, 400);
  if (password.length < 8) return json({ error: 'La contraseña debe tener al menos 8 caracteres.' }, 400);
  if (rol !== 'admin' && rol !== 'asesor') return json({ error: 'Rol no válido.' }, 400);
  const salt = randHex(16);
  const hash = await hashPassword(password, salt);
  try {
    const res = await env.DB.prepare(
      'INSERT INTO usuarios (email, nombre, rol, activo, salt, hash) VALUES (?, ?, ?, 1, ?, ?)'
    ).bind(email, nombre, rol, salt, hash).run();
    return json({ id: res.meta.last_row_id }, 201);
  } catch {
    return json({ error: 'Ya existe un usuario con ese correo.' }, 409);
  }
}

// Cálculo igual al de js/fondo-impacto.js (se recalcula en el servidor para no confiar en el cliente)
function calcular(prima, comisionPct, retencionPct) {
  const bruta = Math.round((prima * comisionPct) / 100);
  const retenciones = Math.round((bruta * retencionPct) / 100);
  const neta = bruta - retenciones;
  const fondo = Math.round((neta * FONDO_PCT) / 100);
  return { bruta, retenciones, neta, fondo };
}

// La base guarda la fecha en UTC; se exporta en hora de Colombia (UTC-5)
function fechaBogota(s) {
  const d = new Date(String(s || '').replace(' ', 'T') + 'Z');
  if (isNaN(d)) return String(s || '');
  return new Intl.DateTimeFormat('es-CO', { timeZone: 'America/Bogota', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false }).format(d);
}

function csvCelda(v) {
  let s = v === null || v === undefined ? '' : String(v);
  // Evita que Excel interprete una celda como fórmula
  if (/^[=+\-@]/.test(s)) s = "'" + s;
  if (/[;"\n\r]/.test(s)) s = '"' + s.replace(/"/g, '""') + '"';
  return s;
}

async function api(request, env, url) {
  const p = url.pathname;
  const m = request.method;

  // ----- Públicas -----
  if (p === '/api/estado' && m === 'GET') {
    const r = await env.DB.prepare('SELECT COUNT(*) AS n FROM usuarios').first();
    return json({ hayUsuarios: r.n > 0 });
  }

  if (p === '/api/setup' && m === 'POST') {
    const body = await leerJson(request);
    if (!body) return json({ error: 'Solicitud no válida.' }, 400);
    if (!env.SETUP_TOKEN || !iguales(String(request.headers.get('x-setup-token') || ''), env.SETUP_TOKEN)) {
      return json({ error: 'Token de configuración incorrecto.' }, 403);
    }
    const r = await env.DB.prepare('SELECT COUNT(*) AS n FROM usuarios').first();
    if (r.n > 0) return json({ error: 'Ya existe un administrador.' }, 409);
    return crearUsuario(env, { ...body, rol: 'admin' }, 'admin');
  }

  if (p === '/api/login' && m === 'POST') {
    const body = await leerJson(request);
    if (!body) return json({ error: 'Solicitud no válida.' }, 400);
    const email = String(body.email || '').trim().toLowerCase();
    const row = await env.DB.prepare('SELECT * FROM usuarios WHERE email = ?').bind(email).first();
    const generico = json({ error: 'Correo o contraseña incorrectos.' }, 401);
    if (!row || !row.activo) return generico;
    const hash = await hashPassword(String(body.password || ''), row.salt);
    if (!iguales(hash, row.hash)) return generico;
    await env.DB.prepare('DELETE FROM sesiones WHERE expira < ?').bind(Date.now()).run();
    const token = randHex(32);
    await env.DB.prepare('INSERT INTO sesiones (token, usuario_id, expira) VALUES (?, ?, ?)')
      .bind(token, row.id, Date.now() + SESION_MS).run();
    return json(
      { usuario: { id: row.id, email: row.email, nombre: row.nombre, rol: row.rol } },
      200,
      { 'set-cookie': cookieSesion(token, SESION_MS / 1000) }
    );
  }

  if (p === '/api/logout' && m === 'POST') {
    const token = leerCookie(request, 'sid');
    if (token) await env.DB.prepare('DELETE FROM sesiones WHERE token = ?').bind(token).run();
    return json({ ok: true }, 200, { 'set-cookie': cookieSesion('', 0) });
  }

  // ----- Requieren sesión -----
  const u = await usuarioActual(env, request);
  if (p === '/api/me' && m === 'GET') {
    if (!u) return json({ error: 'No autenticado.' }, 401);
    return json({ usuario: { id: u.id, email: u.email, nombre: u.nombre, rol: u.rol } });
  }
  if (!u) return json({ error: 'Inicie sesión para continuar.' }, 401);

  if (p === '/api/password' && m === 'POST') {
    const body = await leerJson(request);
    if (!body) return json({ error: 'Solicitud no válida.' }, 400);
    const row = await env.DB.prepare('SELECT salt, hash FROM usuarios WHERE id = ?').bind(u.id).first();
    const actual = await hashPassword(String(body.actual || ''), row.salt);
    if (!iguales(actual, row.hash)) return json({ error: 'La contraseña actual no es correcta.' }, 400);
    const nueva = String(body.nueva || '');
    if (nueva.length < 8) return json({ error: 'La nueva contraseña debe tener al menos 8 caracteres.' }, 400);
    const salt = randHex(16);
    const hash = await hashPassword(nueva, salt);
    await env.DB.prepare('UPDATE usuarios SET salt = ?, hash = ? WHERE id = ?').bind(salt, hash, u.id).run();
    return json({ ok: true });
  }

  if (p === '/api/perfil' && m === 'POST') {
    const body = await leerJson(request);
    if (!body) return json({ error: 'Solicitud no válida.' }, 400);
    const nombre = String(body.nombre || '').trim();
    const email = String(body.email || '').trim().toLowerCase();
    if (!nombre) return json({ error: 'Escriba su nombre.' }, 400);
    if (!EMAIL_RE.test(email)) return json({ error: 'Correo no válido.' }, 400);
    try {
      await env.DB.prepare('UPDATE usuarios SET nombre = ?, email = ? WHERE id = ?').bind(nombre, email, u.id).run();
    } catch {
      return json({ error: 'Ya existe un usuario con ese correo.' }, 409);
    }
    return json({ ok: true, usuario: { id: u.id, email, nombre, rol: u.rol } });
  }

  // ----- Administración de usuarios (solo admin) -----
  if (p === '/api/usuarios') {
    if (u.rol !== 'admin') return json({ error: 'Solo el administrador puede gestionar usuarios.' }, 403);
    if (m === 'GET') {
      const rs = await env.DB.prepare('SELECT id, email, nombre, rol, activo, creado FROM usuarios ORDER BY nombre').all();
      return json({ usuarios: rs.results });
    }
    if (m === 'POST') {
      const body = await leerJson(request);
      if (!body) return json({ error: 'Solicitud no válida.' }, 400);
      return crearUsuario(env, body, 'asesor');
    }
  }

  const mUsuario = p.match(/^\/api\/usuarios\/(\d+)$/);
  if (mUsuario && m === 'DELETE') {
    if (u.rol !== 'admin') return json({ error: 'Solo el administrador puede gestionar usuarios.' }, 403);
    const id = parseInt(mUsuario[1], 10);
    if (id === u.id) return json({ error: 'No puede eliminar su propio usuario.' }, 400);
    const cuenta = await env.DB.prepare('SELECT COUNT(*) AS n FROM registros WHERE usuario_id = ?').bind(id).first();
    if (cuenta.n > 0) {
      return json({ error: 'Este usuario tiene ' + cuenta.n + ' registro(s) guardados. Desactívelo en lugar de eliminarlo para conservar los registros.' }, 409);
    }
    await env.DB.prepare('DELETE FROM sesiones WHERE usuario_id = ?').bind(id).run();
    await env.DB.prepare('DELETE FROM usuarios WHERE id = ?').bind(id).run();
    return json({ ok: true });
  }
  if (mUsuario && m === 'PATCH') {
    if (u.rol !== 'admin') return json({ error: 'Solo el administrador puede gestionar usuarios.' }, 403);
    const id = parseInt(mUsuario[1], 10);
    const body = await leerJson(request);
    if (!body) return json({ error: 'Solicitud no válida.' }, 400);
    if (id === u.id && body.activo === false) return json({ error: 'No puede desactivar su propio usuario.' }, 400);
    if (id === u.id && body.rol && body.rol !== 'admin') return json({ error: 'No puede quitarse el rol de administrador.' }, 400);
    const sets = [];
    const vals = [];
    if (typeof body.activo === 'boolean') { sets.push('activo = ?'); vals.push(body.activo ? 1 : 0); }
    if (body.rol === 'admin' || body.rol === 'asesor') { sets.push('rol = ?'); vals.push(body.rol); }
    if (body.nombre && String(body.nombre).trim()) { sets.push('nombre = ?'); vals.push(String(body.nombre).trim()); }
    if (body.password) {
      if (String(body.password).length < 8) return json({ error: 'La contraseña debe tener al menos 8 caracteres.' }, 400);
      const salt = randHex(16);
      sets.push('salt = ?', 'hash = ?');
      vals.push(salt, await hashPassword(String(body.password), salt));
    }
    if (!sets.length) return json({ error: 'Nada que actualizar.' }, 400);
    vals.push(id);
    await env.DB.prepare(`UPDATE usuarios SET ${sets.join(', ')} WHERE id = ?`).bind(...vals).run();
    if (typeof body.activo === 'boolean' && !body.activo) {
      await env.DB.prepare('DELETE FROM sesiones WHERE usuario_id = ?').bind(id).run();
    }
    return json({ ok: true });
  }

  // ----- Registros (admin y asesor ven todos) -----
  if (p === '/api/registros' && m === 'GET') {
    const rs = await env.DB.prepare(
      `SELECT r.id, r.creado, r.empresa, r.eje, r.tema, r.actividad, r.prima_total, r.comision_neta_total, r.fondo_total, us.nombre AS asesor
       FROM registros r JOIN usuarios us ON us.id = r.usuario_id ORDER BY r.id DESC LIMIT 500`
    ).all();
    const ps = await env.DB.prepare(
      'SELECT registro_id, numero, compania, ramo, vigencia_inicio, vigencia_fin, prima, comision_pct, retencion_pct, comision_bruta, retenciones, comision_neta, fondo FROM polizas ORDER BY id'
    ).all();
    const porRegistro = new Map();
    for (const pol of ps.results) {
      if (!porRegistro.has(pol.registro_id)) porRegistro.set(pol.registro_id, []);
      porRegistro.get(pol.registro_id).push(pol);
    }
    const registros = rs.results.map((r) => ({ ...r, polizas: porRegistro.get(r.id) || [] }));
    return json({ registros });
  }

  if (p === '/api/registros' && m === 'POST') {
    const body = await leerJson(request);
    if (!body) return json({ error: 'Solicitud no válida.' }, 400);
    const empresa = String(body.empresa || '').trim();
    if (!empresa) return json({ error: 'Falta el nombre de la empresa.' }, 400);
    if (!Array.isArray(body.polizas) || body.polizas.length === 0 || body.polizas.length > 50) {
      return json({ error: 'Debe registrar entre 1 y 50 pólizas.' }, 400);
    }
    const filas = [];
    let tPrima = 0, tNeta = 0, tFondo = 0;
    for (const pol of body.polizas) {
      const numero = String(pol.numero || '').trim();
      const prima = Math.round(Number(pol.prima));
      const c = Number(pol.comisionPct);
      const r = Number(pol.retencionPct);
      if (!numero) return json({ error: 'Cada póliza necesita número o cotización.' }, 400);
      if (!/^\d{2}-\d{2}-\d{4}$/.test(String(pol.vigIni || '')) || !/^\d{2}-\d{2}-\d{4}$/.test(String(pol.vigFin || ''))) {
        return json({ error: 'Las fechas de vigencia deben tener formato DD-MM-AAAA.' }, 400);
      }
      if (!Number.isFinite(prima) || prima <= 0) return json({ error: 'Cada póliza necesita una prima mayor a cero.' }, 400);
      if (!Number.isFinite(c) || c < 0 || c > 100 || !Number.isFinite(r) || r < 0 || r > 100) {
        return json({ error: 'Los porcentajes deben estar entre 0 y 100.' }, 400);
      }
      const x = calcular(prima, c, r);
      tPrima += prima; tNeta += x.neta; tFondo += x.fondo;
      filas.push({ numero, compania: String(pol.compania || ''), ramo: String(pol.ramo || ''),
        vigIni: String(pol.vigIni || ''), vigFin: String(pol.vigFin || ''), prima, c, r, x });
    }
    const res = await env.DB.prepare(
      'INSERT INTO registros (usuario_id, empresa, eje, tema, actividad, prima_total, comision_neta_total, fondo_total) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).bind(u.id, empresa, String(body.eje || ''), String(body.tema || ''), String(body.actividad || ''), tPrima, tNeta, tFondo).run();
    const registroId = res.meta.last_row_id;
    await env.DB.batch(filas.map((f) => env.DB.prepare(
      `INSERT INTO polizas (registro_id, numero, compania, ramo, vigencia_inicio, vigencia_fin, prima, comision_pct, retencion_pct, comision_bruta, retenciones, comision_neta, fondo)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(registroId, f.numero, f.compania, f.ramo, f.vigIni, f.vigFin, f.prima, f.c, f.r, f.x.bruta, f.x.retenciones, f.x.neta, f.x.fondo)));
    return json({ id: registroId }, 201);
  }

  const mReg = p.match(/^\/api\/registros\/(\d+)$/);
  if (mReg && m === 'GET') {
    const id = parseInt(mReg[1], 10);
    const reg = await env.DB.prepare(
      'SELECT id, creado, empresa, eje, tema, actividad FROM registros WHERE id = ?'
    ).bind(id).first();
    if (!reg) return json({ error: 'Registro no encontrado.' }, 404);
    const ps = await env.DB.prepare(
      'SELECT numero, compania, ramo, vigencia_inicio, vigencia_fin, prima, comision_pct, retencion_pct FROM polizas WHERE registro_id = ? ORDER BY id'
    ).bind(id).all();
    return json({ registro: reg, polizas: ps.results });
  }

  if (mReg && m === 'PUT') {
    const id = parseInt(mReg[1], 10);
    const existe = await env.DB.prepare('SELECT id FROM registros WHERE id = ?').bind(id).first();
    if (!existe) return json({ error: 'Registro no encontrado.' }, 404);
    const body = await leerJson(request);
    if (!body) return json({ error: 'Solicitud no válida.' }, 400);
    const empresa = String(body.empresa || '').trim();
    if (!empresa) return json({ error: 'Falta el nombre de la empresa.' }, 400);
    if (!Array.isArray(body.polizas) || body.polizas.length === 0 || body.polizas.length > 50) {
      return json({ error: 'Debe registrar entre 1 y 50 pólizas.' }, 400);
    }
    const filas = [];
    let tPrima = 0, tNeta = 0, tFondo = 0;
    for (const pol of body.polizas) {
      const numero = String(pol.numero || '').trim();
      const prima = Math.round(Number(pol.prima));
      const c = Number(pol.comisionPct);
      const r = Number(pol.retencionPct);
      if (!numero) return json({ error: 'Cada póliza necesita número o cotización.' }, 400);
      if (!/^\d{2}-\d{2}-\d{4}$/.test(String(pol.vigIni || '')) || !/^\d{2}-\d{2}-\d{4}$/.test(String(pol.vigFin || ''))) {
        return json({ error: 'Las fechas de vigencia deben tener formato DD-MM-AAAA.' }, 400);
      }
      if (!Number.isFinite(prima) || prima <= 0) return json({ error: 'Cada póliza necesita una prima mayor a cero.' }, 400);
      if (!Number.isFinite(c) || c < 0 || c > 100 || !Number.isFinite(r) || r < 0 || r > 100) {
        return json({ error: 'Los porcentajes deben estar entre 0 y 100.' }, 400);
      }
      const x = calcular(prima, c, r);
      tPrima += prima; tNeta += x.neta; tFondo += x.fondo;
      filas.push({ numero, compania: String(pol.compania || ''), ramo: String(pol.ramo || ''),
        vigIni: String(pol.vigIni || ''), vigFin: String(pol.vigFin || ''), prima, c, r, x });
    }
    await env.DB.batch([
      env.DB.prepare(
        'UPDATE registros SET empresa = ?, eje = ?, tema = ?, actividad = ?, prima_total = ?, comision_neta_total = ?, fondo_total = ? WHERE id = ?'
      ).bind(empresa, String(body.eje || ''), String(body.tema || ''), String(body.actividad || ''), tPrima, tNeta, tFondo, id),
      env.DB.prepare('DELETE FROM polizas WHERE registro_id = ?').bind(id),
      ...filas.map((f) => env.DB.prepare(
        `INSERT INTO polizas (registro_id, numero, compania, ramo, vigencia_inicio, vigencia_fin, prima, comision_pct, retencion_pct, comision_bruta, retenciones, comision_neta, fondo)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(id, f.numero, f.compania, f.ramo, f.vigIni, f.vigFin, f.prima, f.c, f.r, f.x.bruta, f.x.retenciones, f.x.neta, f.x.fondo)),
    ]);
    return json({ id });
  }

  if (p === '/api/export.csv' && m === 'GET') {
    const rs = await env.DB.prepare(
      `SELECT r.id, r.creado, us.nombre AS asesor, r.empresa, r.eje, r.tema, r.actividad,
              p.numero, p.compania, p.ramo, p.vigencia_inicio, p.vigencia_fin, p.prima, p.comision_pct, p.retencion_pct,
              p.comision_bruta, p.retenciones, p.comision_neta, p.fondo
       FROM polizas p JOIN registros r ON r.id = p.registro_id JOIN usuarios us ON us.id = r.usuario_id
       ORDER BY r.id, p.id`
    ).all();
    const cab = ['Registro', 'Fecha', 'Asesor', 'Empresa', 'Frente', 'Tema de charla', 'Actividad',
      'Póliza', 'Compañía', 'Ramo', 'Vigencia inicio', 'Vigencia fin', 'Prima (COP)', '% Comisión',
      '% Retefuente', 'Comisión bruta (COP)', 'Retenciones (COP)', 'Comisión neta (COP)', 'Fondo de impacto (COP)'];
    const lineas = [cab.map(csvCelda).join(';')];
    for (const f of rs.results) {
      lineas.push([f.id, fechaBogota(f.creado), f.asesor, f.empresa, f.eje, f.tema, f.actividad, f.numero, f.compania, f.ramo,
        f.vigencia_inicio, f.vigencia_fin, f.prima, f.comision_pct, f.retencion_pct, f.comision_bruta,
        f.retenciones, f.comision_neta, f.fondo].map(csvCelda).join(';'));
    }
    const fecha = new Date().toISOString().slice(0, 10);
    return new Response('﻿' + lineas.join('\r\n'), {
      headers: {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': `attachment; filename="registros-ossa-vega-${fecha}.csv"`,
        'cache-control': 'no-store',
      },
    });
  }

  // ----- Copias de seguridad y borrado (solo admin) -----
  if (p.startsWith('/api/admin/')) {
    if (u.rol !== 'admin') return json({ error: 'Solo el administrador puede realizar esta acción.' }, 403);

    if (p === '/api/admin/backup' && m === 'GET') {
      const rs = await env.DB.prepare(
        `SELECT r.id, r.creado, us.email AS asesor_email, r.empresa, r.eje, r.tema, r.actividad,
                r.prima_total, r.comision_neta_total, r.fondo_total
         FROM registros r JOIN usuarios us ON us.id = r.usuario_id ORDER BY r.id`
      ).all();
      const ps = await env.DB.prepare('SELECT * FROM polizas ORDER BY id').all();
      const copia = { version: 1, creado: new Date().toISOString(), registros: rs.results, polizas: ps.results };
      const fecha = copia.creado.slice(0, 10);
      return new Response(JSON.stringify(copia, null, 2), {
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'content-disposition': `attachment; filename="backup-ossa-vega-${fecha}.json"`,
          'cache-control': 'no-store',
        },
      });
    }

    if (p === '/api/admin/restaurar' && m === 'POST') {
      const body = await leerJson(request);
      if (!body || body.confirmar !== 'RESTAURAR') return json({ error: 'Confirmación no válida.' }, 400);
      const c = body.copia;
      if (!c || c.version !== 1 || !Array.isArray(c.registros) || !Array.isArray(c.polizas)) {
        return json({ error: 'El archivo no es una copia de seguridad válida.' }, 400);
      }
      if (c.registros.length > 20000 || c.polizas.length > 100000) return json({ error: 'La copia es demasiado grande.' }, 400);

      const usuariosRs = await env.DB.prepare('SELECT id, email FROM usuarios').all();
      const porEmail = new Map(usuariosRs.results.map((x) => [x.email, x.id]));
      const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
      const txt = (v) => (v === null || v === undefined ? null : String(v));

      const sentencias = [
        env.DB.prepare('DELETE FROM polizas'),
        env.DB.prepare('DELETE FROM registros'),
      ];
      for (const r of c.registros) {
        const uid = porEmail.get(String(r.asesor_email || '').toLowerCase()) || u.id;
        sentencias.push(env.DB.prepare(
          `INSERT INTO registros (id, creado, usuario_id, empresa, eje, tema, actividad, prima_total, comision_neta_total, fondo_total)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).bind(num(r.id), txt(r.creado) || '', uid, txt(r.empresa) || '', txt(r.eje), txt(r.tema), txt(r.actividad),
          num(r.prima_total), num(r.comision_neta_total), num(r.fondo_total)));
      }
      for (const q of c.polizas) {
        sentencias.push(env.DB.prepare(
          `INSERT INTO polizas (id, registro_id, numero, compania, ramo, vigencia_inicio, vigencia_fin, prima, comision_pct, retencion_pct, comision_bruta, retenciones, comision_neta, fondo)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).bind(q.id === null || q.id === undefined ? null : num(q.id), num(q.registro_id), txt(q.numero) || '', txt(q.compania), txt(q.ramo),
          txt(q.vigencia_inicio), txt(q.vigencia_fin), num(q.prima), num(q.comision_pct), num(q.retencion_pct),
          num(q.comision_bruta), num(q.retenciones), num(q.comision_neta), num(q.fondo)));
      }
      // D1 agrupa las sentencias en lotes; se ejecutan en orden (borrado, registros y luego pólizas)
      for (let i = 0; i < sentencias.length; i += 50) {
        await env.DB.batch(sentencias.slice(i, i + 50));
      }
      return json({ ok: true, registros: c.registros.length, polizas: c.polizas.length });
    }

    if (p === '/api/admin/borrar-registros' && m === 'POST') {
      const body = await leerJson(request);
      if (!body || body.confirmar !== 'BORRAR') return json({ error: 'Confirmación no válida.' }, 400);
      await env.DB.batch([
        env.DB.prepare('DELETE FROM polizas'),
        env.DB.prepare('DELETE FROM registros'),
      ]);
      return json({ ok: true });
    }
  }

  return json({ error: 'No encontrado.' }, 404);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    // Modo mantenimiento (env.MODO_MANTENIMIENTO = "on" en wrangler.jsonc): todas las páginas muestran
    // solo la página de mantenimiento, sin menú. La API, las imágenes y la propia página siguen disponibles.
    if (env.MODO_MANTENIMIENTO === 'on' && !url.pathname.startsWith('/api/') &&
        !url.pathname.startsWith('/img/') && !url.pathname.startsWith('/mantenimiento/')) {
      return env.ASSETS.fetch(new Request(new URL('/mantenimiento/index.html', url), request));
    }
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);
    try {
      return await api(request, env, url);
    } catch (e) {
      return json({ error: 'Error interno del servidor.' }, 500);
    }
  },
};
