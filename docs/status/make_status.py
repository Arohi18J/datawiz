# Builds the data files for the "DataWiz project status" dashboard.
# Inputs: docs/STATE.md (checklist per phase) and the Oracle load results that `dw run progress` returned on 2026-12-13.
import json, re, sys, os

ROOT = sys.argv[1]  # the DataWiz repository
OUT = os.path.dirname(os.path.abspath(__file__))
CODE = open(os.path.abspath(__file__), encoding='utf-8').read()

def write(name, rows, inputs):
    meta = [{'label': 'make_status.py', 'value': CODE, 'type': 'code', 'lang': 'python'}, {'label': 'Input', 'value': inputs}]
    with open(os.path.join(OUT, name), 'w', encoding='utf-8') as f:
        json.dump({'rows': rows, 'meta': meta}, f, ensure_ascii=False, indent=1)

# 1. Checklist per phase, counted from docs/STATE.md ("- [x]" done, "- [ ]" open).
NAMES = {'Phase 0': 'Research and design', 'P1': 'Database and security', 'P2': 'Reading legacy files', 'P3': 'HDL checks and fixes',
         'P4': 'Mapping and HDL files', 'P5': 'Oracle connection', 'P6': 'Stage engine and approvals', 'P7': 'Web interface', 'P8': 'Hardening'}
phases, sec = [], None
for line in open(os.path.join(ROOT, 'docs', 'STATE.md'), encoding='utf-8'):
    m = re.match(r'### (Phase 0|P\d)\b', line)
    if m:
        sec = {'phase': m.group(1), 'area': NAMES[m.group(1)], 'done': 0, 'open': 0}; phases.append(sec); continue
    if line.startswith('## '): sec = None
    m = re.match(r'- \[( |x)\] ', line)
    if m and sec: sec['done' if m.group(1) == 'x' else 'open'] += 1
for p in phases: p['total'] = p['done'] + p['open']
write('phases.json', phases, 'docs/STATE.md checklist, 2026-12-13')

# 2. Loads into the Oracle TEST pod, from `dw run progress` and `dw run results`.
loads = [
 {'run': 'Grades wave 1', 'request_id': '4078669', 'date': '2026-12-13', 'data': 'Real grades', 'outcome': 'Failed', 'sent': 3, 'loaded': 0, 'failed': 3,
  'reason': 'SourceSystemOwner DATAWIZ unknown on the pod; now HRC_SQLLOADER'},
 {'run': 'Grades wave 2', 'request_id': '4078752', 'date': '2026-12-13', 'data': 'Real grades', 'outcome': 'Loaded', 'sent': 3, 'loaded': 3, 'failed': 0,
  'reason': 'All 3 grades (G40000, G50000, G60000) loaded'},
 {'run': 'Practice run', 'request_id': '4078894', 'date': '2026-12-13', 'data': 'Fictional sample', 'outcome': 'Completed with errors', 'sent': 128, 'loaded': 5, 'failed': 123,
  'reason': 'Only the 5 jobs loaded; see the objects below'}]
write('loads.json', loads, 'Oracle data-set status for requests 4078669, 4078752, 4078894')

objects = [
 {'object': 'Grade', 'sent': 4, 'loaded': 0, 'failed': 4, 'reason': 'Grade codes G1-G4 already exist in the Common Set', 'fix': 'None needed: sample codes clash with existing grades'},
 {'object': 'Location', 'sent': 4, 'loaded': 0, 'failed': 4, 'reason': 'State is required for US addresses', 'fix': 'Fixed: State goes in Region2; DataWiz now asks for it'},
 {'object': 'Job', 'sent': 5, 'loaded': 5, 'failed': 0, 'reason': 'Jobs loaded; their valid-grade lines were rejected', 'fix': 'Fixed: valid grades now written as JobGrade'},
 {'object': 'Department', 'sent': 6, 'loaded': 0, 'failed': 6, 'reason': 'Their locations did not load', 'fix': 'Follows the Location fix'},
 {'object': 'Worker', 'sent': 109, 'loaded': 0, 'failed': 109, 'reason': 'Jobs started 2020, after the hire dates; locations missing', 'fix': 'Fixed: new check moves a job start date back to the first hire'}]
write('practice_objects.json', objects, 'Oracle messages for request 4078894 (practice run)')

# 3. Work still open, from docs/STATE.md "Next action" and the open checklist items.
remaining = [
 {'item': 'Load real Locations, then Jobs and Departments, then Workers', 'when': 'Before relying on it', 'waiting_on': 'Your legacy files'},
 {'item': 'Confirm JobGrade and the US State field on the pod', 'when': 'Before relying on it', 'waiting_on': 'Next real Job and Location load'},
 {'item': 'Dedicated Oracle integration user instead of a personal login', 'when': 'Before relying on it', 'waiting_on': 'Your Oracle admin'},
 {'item': 'Turn four-eyes approval back on', 'when': 'Before production', 'waiting_on': 'Your go-ahead'},
 {'item': 'Bank accounts, department hierarchy, salary currency and reasons', 'when': 'Before relying on it', 'waiting_on': 'Build work'},
 {'item': 'Host on a server with HTTPS for colleagues', 'when': 'Production', 'waiting_on': 'Build work and a server'},
 {'item': 'Company single sign-on instead of tokens', 'when': 'Production', 'waiting_on': 'Build work and your identity provider'},
 {'item': 'Background job queue for large files', 'when': 'Production', 'waiting_on': 'Build work'},
 {'item': 'Streaming readers for files over 200 MB', 'when': 'Production', 'waiting_on': 'Build work'},
 {'item': 'Accessibility review; SOAP error report download; OAuth to Oracle', 'when': 'Nice to have', 'waiting_on': 'Build work'}]
write('remaining.json', remaining, 'docs/STATE.md, 2026-12-13')
print('ok', [p['area'] for p in phases])
