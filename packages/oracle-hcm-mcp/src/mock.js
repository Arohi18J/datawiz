// Mock Oracle HCM pod for tests and demos: the HDL REST resources (dataLoadDataSets) and the SOAP path
// (UCM GenericSoapPort + HCMDataLoader). It unzips what it receives, "loads" it step by step on each status
// call, and fails the records you name. It listens on 127.0.0.1 only. Response shapes follow our reading of
// Oracle's documentation and must be checked against a real pod (TDD 07).
import { createServer } from 'node:http';
import { XMLParser } from 'fast-xml-parser';
import { unzip, readDat } from '@datawiz/hdl';

const REST = '/hcmRestApi/resources/11.13.18.05/dataLoadDataSets';

/**
 * opts: { username, password, failKeys: { Worker: { E1005: 'message' } }, restDisabled, stepsPerPhase,
 *   restCreateForbidden (createFileDataSet answers 403, as without the 25A REST privilege), dropCreateOnce (creates the
 *   data set but drops the connection without answering, once) }
 * Returns { url, close(), state } once listening.
 */
export async function startMockOracle(opts = {}) {
  const { username = 'mock_user', password = 'mock_pass', failKeys = {}, restDisabled = false, stepsPerPhase = 1, restCreateForbidden = false } = opts;
  // reference: { locationsV2: [{ LocationCode, SetCode, ... }], ... } answers the read-only lookups; failRule(object, root, lines) → message fails a record by its content.
  const { reference = {}, failRule = null } = opts;
  let dropCreate = !!opts.dropCreateOnce;
  const content = new Map(), sets = new Map(); let seq = 0;
  const state = { content, sets, calls: [] };
  const xml = new XMLParser({ ignoreAttributes: false, removeNSPrefix: true, processEntities: false });

  function createDataSet(contentId) {
    const zipBuf = content.get(contentId); if (!zipBuf) return null;
    const id = 300000 + ++seq;
    const objects = unzip(zipBuf).filter(e => e.name.endsWith('.dat')).map((e, k) => {
      const d = readDat(e.data.toString('utf8'));
      const raw = e.data.toString('utf8').split(/\r?\n/);
      const byRule = r => failRule?.(d.object, r, d.lines.filter(l => d.rootOf.get(l.ssid) === r || l.ssid === r).map(l => raw[l.line - 1])) || null;
      const fails = Object.fromEntries(d.roots.map(r => [r, failKeys[d.object]?.[r] ?? byRule(r)]).filter(([, m]) => m));
      const failed = d.roots.filter(r => fails[r]);
      return { id: id * 10 + k, name: d.object, file: e.name, total: d.roots.length, failed, messages: failed.map(r => ({
        SourceSystemOwner: null, SourceSystemId: r, MessageTypeCode: 'ORA_ERROR', MessageText: fails[r],
        FileLine: d.lines.find(l => l.ssid === r)?.line ?? null })) };
    });
    const ds = { id, contentId, objects, polls: 0 };
    sets.set(id, ds);
    return ds;
  }
  // Each status call moves the data set on: queued → importing → loading → done.
  function view(ds) {
    const step = Math.floor(ds.polls / stepsPerPhase);
    const phase = ['queued', 'importing', 'loading', 'done'][Math.min(step, 3)];
    const anyFail = ds.objects.some(o => o.failed.length);
    return {
      RequestId: ds.id, ContentId: ds.contentId, phase,
      DataSetStatusCode: phase === 'done' ? (anyFail ? 'ORA_ERROR' : 'ORA_SUCCESS') : phase === 'queued' ? 'ORA_IN_QUEUE' : 'ORA_IN_PROGRESS',
      ImportPercentageComplete: { queued: 0, importing: 50, loading: 100, done: 100 }[phase],
      LoadPercentageComplete: { queued: 0, importing: 0, loading: 50, done: 100 }[phase],
      objects: ds.objects.map(o => {
        const imp = phase === 'queued' ? 0 : phase === 'importing' ? Math.floor(o.total / 2) : o.total;
        const loaded = phase === 'done' ? o.total - o.failed.length : phase === 'loading' ? Math.floor((o.total - o.failed.length) / 2) : 0;
        return { DataSetBusObjId: o.id, BusinessObjectDiscriminator: o.name, FileName: o.file, ImportTotalCount: o.total, ImportSuccessCount: imp, ImportErrorCount: 0,
          LoadTotalCount: o.total, LoadSuccessCount: loaded, LoadErrorCount: phase === 'done' ? o.failed.length : 0,
          LoadStatusCode: phase === 'done' ? (o.failed.length ? 'ORA_ERROR' : 'ORA_SUCCESS') : 'ORA_IN_PROGRESS' };
      })
    };
  }

  const send = (res, code, body, type = 'application/json') => { res.writeHead(code, { 'content-type': type }); res.end(type === 'application/json' ? JSON.stringify(body) : body); };
  const soapEnv = inner => `<?xml version="1.0" encoding="UTF-8"?><env:Envelope xmlns:env="http://schemas.xmlsoap.org/soap/envelope/"><env:Body>${inner}</env:Body></env:Envelope>`;

  const server = createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks).toString('utf8');
    const url = new URL(req.url, 'http://x');
    state.calls.push(`${req.method} ${url.pathname}`);
    const auth = req.headers.authorization || '';
    if (auth !== `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`) return send(res, 401, { title: 'Unauthorized' });
    try {
      const refm = url.pathname.match(/^\/(?:hcm|fscm)RestApi\/resources\/11\.13\.18\.05\/([A-Za-z0-9]+)$/);
      if (req.method === 'GET' && refm && refm[1] !== 'dataLoadDataSets') {
        const all = reference[refm[1]]; if (!all) return send(res, 404, { title: 'Not Found' });
        const q = url.searchParams.get('q')?.match(/^(\w+)='([^']*)'$/);
        const items = q ? all.filter(x => String(x[q[1]]) === q[2]) : all;
        const limit = +url.searchParams.get('limit') || 25;
        return send(res, 200, { items: items.slice(0, limit), count: Math.min(items.length, limit), hasMore: items.length > limit });
      }
      if (url.pathname.startsWith(REST)) {
        if (restDisabled) return send(res, 404, { title: 'Not Found' });
        const rest = url.pathname.slice(REST.length);
        if (req.method === 'GET' && rest === '') {
          const q = url.searchParams.get('q')?.match(/^ContentId='([^']+)'$/)?.[1];
          const items = q ? [...sets.values()].filter(d => d.contentId === q).map(d => ({ RequestId: d.id, ContentId: d.contentId })) : [];
          return send(res, 200, { items, count: items.length, hasMore: false });
        }
        if (req.method === 'POST' && rest === '/action/uploadFile') {
          const j = JSON.parse(body); const id = `UCMFA${String(++seq).padStart(8, '0')}`;
          content.set(id, Buffer.from(j.content, 'base64'));
          return send(res, 200, { result: { ContentId: id, FileName: j.fileName } });
        }
        if (req.method === 'POST' && rest === '/action/createFileDataSet') {
          if (restCreateForbidden) return send(res, 403, { title: 'Forbidden', detail: 'missing privilege HRC_CREATE_FILE_DATA_SET_USING_REST_PRIV' });
          const ds = createDataSet(JSON.parse(body).contentId);
          if (ds && dropCreate) { dropCreate = false; return req.socket.destroy(); }
          return ds ? send(res, 200, { result: { RequestId: ds.id } }) : send(res, 400, { title: 'unknown content id' });
        }
        let m = rest.match(/^\/(\d+)$/);
        if (req.method === 'GET' && m) {
          const ds = sets.get(+m[1]); if (!ds) return send(res, 404, { title: 'Not Found' });
          ds.polls++; const v = view(ds); const { objects, phase, ...top } = v; return send(res, 200, top);
        }
        m = rest.match(/^\/(\d+)\/child\/businessObjects$/);
        if (req.method === 'GET' && m) { const ds = sets.get(+m[1]); if (!ds) return send(res, 404, {}); return send(res, 200, { items: view(ds).objects, count: ds.objects.length, hasMore: false }); }
        m = rest.match(/^\/(\d+)\/child\/businessObjects\/(\d+)\/child\/messages$/);
        if (req.method === 'GET' && m) {
          const o = sets.get(+m[1])?.objects.find(x => x.id === +m[2]); if (!o) return send(res, 404, {});
          const offset = +(url.searchParams.get('offset') || 0), limit = +(url.searchParams.get('limit') || 25);
          return send(res, 200, { items: o.messages.slice(offset, offset + limit), count: Math.min(limit, Math.max(0, o.messages.length - offset)), hasMore: offset + limit < o.messages.length });
        }
        return send(res, 404, { title: 'Not Found' });
      }
      if (url.pathname === '/idcws/GenericSoapPort' && req.method === 'POST') {
        const doc = xml.parse(body).Envelope.Body.GenericRequest;
        const fields = Object.fromEntries([].concat(doc.Service.Document.Field).map(f => [f['@_name'], f['#text']]));
        if (fields.dSecurityGroup !== 'FAFusionImportExport' || fields.dDocAccount !== 'hcm$/dataloader$/import$') return send(res, 400, soapEnv('<env:Fault><faultstring>bad security group or account</faultstring></env:Fault>'), 'text/xml');
        const file = doc.Service.Document.File;
        const id = `UCMFA${String(++seq).padStart(8, '0')}`;
        content.set(id, Buffer.from(String(file.Contents), 'base64'));
        return send(res, 200, soapEnv(`<ns2:GenericResponse xmlns:ns2="http://www.oracle.com/UCM"><ns2:Service IdcService="CHECKIN_UNIVERSAL"><ns2:Document><ns2:Field name="dDocName">${id}</ns2:Field><ns2:Field name="StatusCode">0</ns2:Field></ns2:Document></ns2:Service></ns2:GenericResponse>`), 'text/xml');
      }
      if (url.pathname === '/hcmService/HCMDataLoader' && req.method === 'POST') {
        const b = xml.parse(body).Envelope.Body;
        if (b.importAndLoadData) {
          const ds = createDataSet(String(b.importAndLoadData.ContentId));
          if (!ds) return send(res, 500, soapEnv('<env:Fault><faultcode>env:Server</faultcode><faultstring>unknown content id</faultstring></env:Fault>'), 'text/xml');
          return send(res, 200, soapEnv(`<ns0:importAndLoadDataResponse xmlns:ns0="http://xmlns.oracle.com/apps/hcm/common/dataLoader/core/dataLoaderIntegrationService/types/"><ns2:result xmlns:ns2="http://xmlns.oracle.com/apps/hcm/common/dataLoader/core/dataLoaderIntegrationService/types/">${ds.id}</ns2:result></ns0:importAndLoadDataResponse>`), 'text/xml');
        }
        if (b.getDataSetStatus) {
          const pid = String(b.getDataSetStatus.Parameters).match(/ProcessId=(\d+)/)?.[1];
          const ds = sets.get(+pid); if (!ds) return send(res, 500, soapEnv('<env:Fault><faultstring>unknown process</faultstring></env:Fault>'), 'text/xml');
          ds.polls++; const v = view(ds);
          const status = v.phase === 'done' ? (v.DataSetStatusCode === 'ORA_SUCCESS' ? 'COMPLETED' : 'COMPLETED_WITH_ERRORS') : v.phase === 'queued' ? 'NOT_STARTED' : 'IN_PROGRESS';
          const bos = v.objects.map(o => `<BUSINESS_OBJECT><NAME>${o.BusinessObjectDiscriminator}</NAME><DATA_FILE_NAME>${o.FileName}</DATA_FILE_NAME><IMPORT><TOTAL_COUNT>${o.ImportTotalCount}</TOTAL_COUNT><SUCCESS_COUNT>${o.ImportSuccessCount}</SUCCESS_COUNT><ERROR_COUNT>0</ERROR_COUNT></IMPORT><LOAD><TOTAL_COUNT>${o.LoadTotalCount}</TOTAL_COUNT><SUCCESS_COUNT>${o.LoadSuccessCount}</SUCCESS_COUNT><ERROR_COUNT>${o.LoadErrorCount}</ERROR_COUNT></LOAD></BUSINESS_OBJECT>`).join('');
          const inner = `<DATA_SET_STATUS><DATA_SET><REQUEST_ID>${ds.id}</REQUEST_ID><STATUS>${status}</STATUS>${bos}</DATA_SET></DATA_SET_STATUS>`;
          return send(res, 200, soapEnv(`<ns0:getDataSetStatusResponse xmlns:ns0="http://xmlns.oracle.com/apps/hcm/common/dataLoader/core/dataLoaderIntegrationService/types/"><ns2:result xmlns:ns2="http://xmlns.oracle.com/apps/hcm/common/dataLoader/core/dataLoaderIntegrationService/types/">${inner.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</ns2:result></ns0:getDataSetStatusResponse>`), 'text/xml');
        }
      }
      return send(res, 404, { title: 'Not Found' });
    } catch (err) { return send(res, 500, { title: err.message }); }
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, state, close: () => new Promise(r => server.close(r)) };
}

if (import.meta.url === `file:///${process.argv[1]?.replace(/\\/g, '/')}`) {
  const m = await startMockOracle();
  console.log(`mock Oracle at ${m.url} (user mock_user / mock_pass)`);
}
