// Read-only reference lookups on the tenant's pod (D-051): the values Oracle accepts for codes such as locations, jobs,
// grades, departments, positions, business units, legal employers and reference data sets. Used to resolve load errors.
// Only these resources and fields are read; reference data holds no personal values. Resource names follow Oracle's
// HCM REST catalogue; a pod that lacks one answers 404, which is reported as "not available on this pod".

export const REFERENCE = {
  location: { path: '/hcmRestApi/resources/11.13.18.05/locationsV2', key: 'LocationCode', fields: ['LocationCode', 'LocationName', 'SetCode', 'SetName', 'ActiveStatus', 'EffectiveStartDate', 'EffectiveEndDate'] },
  job: { path: '/hcmRestApi/resources/11.13.18.05/jobs', key: 'JobCode', fields: ['JobCode', 'Name', 'SetCode', 'SetName', 'ActiveStatus', 'EffectiveStartDate', 'EffectiveEndDate'] },
  grade: { path: '/hcmRestApi/resources/11.13.18.05/grades', key: 'GradeCode', fields: ['GradeCode', 'GradeName', 'SetCode', 'SetName', 'ActiveStatus', 'EffectiveStartDate', 'EffectiveEndDate'] },
  department: { path: '/hcmRestApi/resources/11.13.18.05/departmentsLov', key: 'Name', fields: ['Name', 'SetCode', 'SetName', 'ActiveStatus', 'EffectiveStartDate', 'EffectiveEndDate'] },
  position: { path: '/hcmRestApi/resources/11.13.18.05/positions', key: 'PositionCode', fields: ['PositionCode', 'Name', 'BusinessUnitName', 'ActiveStatus', 'EffectiveStartDate', 'EffectiveEndDate'] },
  business_unit: { path: '/hcmRestApi/resources/11.13.18.05/hcmBusinessUnitsLOV', key: 'Name', fields: ['Name', 'BusinessUnitId'] },
  legal_employer: { path: '/hcmRestApi/resources/11.13.18.05/legalEmployersLov', key: 'Name', fields: ['Name', 'LegislationCode'] },
  set: { path: '/fscmRestApi/resources/11.13.18.05/setIdSetsLOV', key: 'SetCode', fields: ['SetCode', 'SetName'] }
};
export const REFERENCE_KINDS = Object.keys(REFERENCE);
const SAFE = /^[^'\\\u0000-\u001f]{1,240}$/;

/** GET the resource, filtered on its key when value is given. Returns { kind, items: [{ ...allow-listed fields }], has_more }. */
export async function lookupReference(getJson, kind, value, limit = 25, set = null, offset = 0) {
  const r = REFERENCE[kind]; if (!r) throw new Error(`unknown reference ${kind}`);
  if (value != null && !SAFE.test(String(value))) throw new Error('that value cannot be looked up');
  if (set != null && (!r.fields.includes('SetCode') || !SAFE.test(String(set)))) throw new Error(`${kind} values cannot be listed by set`);
  const q = value != null ? `&q=${encodeURIComponent(`${r.key}='${value}'`)}` : set != null ? `&q=${encodeURIComponent(`SetCode='${set}'`)}` : '';
  const j = await getJson(`${r.path}?onlyData=true&limit=${Math.min(Math.max(1, limit), 200)}${offset > 0 ? `&offset=${Math.floor(offset)}` : ''}${q}`);
  const items = (j.items || []).map(it => Object.fromEntries(r.fields.filter(f => it[f] !== undefined).map(f => [f, it[f]])));
  // Field names only (never values) of what the pod returned, so a pod that names a field differently can be spotted.
  const fields_seen = [...new Set((j.items || []).flatMap(it => Object.keys(it)))].filter(f => !/^links$/i.test(f)).slice(0, 60);
  return { kind, key: r.key, items, has_more: !!j.hasMore, fields_seen };
}
