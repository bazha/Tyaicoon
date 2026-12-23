import {facadeGate,lightState,nightLook,windowSpec} from './building-light.js';

export const outdoorAdNames = {billboard: 'Billboard', panel: 'Advertising panel', banner: 'Advertising banner', 'poster-column': 'Poster column'};

export function readable(value) {
  return String(value ?? '').replaceAll('_',' ').replace(/^./, c => c.toUpperCase());
}
export function buildingTitle(properties, architecture) {
  const activity = properties.activity;
  const name = activity?.mappedName || properties.name?.trim() || (!architecture?.overlay && architecture?.name);
  if (name) return name;
  if (activity?.addresses?.length) return activity.addresses[0].label;
  const use = activity?.use;
  return use && use !== 'unknown' ? readable(use) + ' building' : 'Building';
}

export function buildingSummary(properties, row, source, architecture, id = architecture?.target) {
  const a = properties.activity;
  if (!a) { row('Building type',readable(properties.building_type)); return; }
  const addresses = [...new Set(a.addresses.map(r => r.label))];
  row('Address',addresses.join(' · '));
  row('Use',readable(a.use));
  const purposes = a.registeredPurposes ?? [];
  row('Registered purpose',[...new Set(purposes.map(r=>r.label || 'Code '+r.code))].join(' · '));
  row('Condition',readable(a.condition));
  row('Building hours',a.hours);
  const state = document.createElement('span');
  const hasWindows = architecture
    ? Boolean(nightLook.profiles?.workplaces?.[architecture.target] || architecture.parts?.some(part => part.illumination === 'window'))
    : Boolean(properties.fabric);
  state.dataset.buildingLighting = hasWindows ? 'windows' : 'shell';
  state.textContent = lightDescription(properties.buildingLight,hasWindows,id);
  row('Light now',state);
  if (a.facade) row('Facade installation',a.facade.description);
  for (const unit of a.premises) {
    row('Premises', [unit.name,readable(unit.category),unit.level != null && 'Level '+unit.level,unit.opening_hours].filter(Boolean).join(' · '));
  }
  return () => {
    row('Mapped type',a.mappedType);
    row('Use evidence',a.useEvidence);
    row('Condition evidence',a.conditionEvidence);
    if (a.source) row('Building record',source(a.source));
    row('Record date',a.date);
    if (properties.name && a.mappedName && properties.name !== a.mappedName) row('Catalog name',properties.name);
    for (const r of purposes) row('Building register',source({name:[r.label || r.code,r.record,r.date].join(' · '),url:r.source}));
    for (const r of a.addresses) row('Address evidence',source({name:[r.label,r.evidence,r.date,r.record].filter(Boolean).join(' · '),url:r.source}));
    for (const u of a.premises) row('Premises record',source({name:[u.name || readable(u.category),u.date,u.membership].filter(Boolean).join(' · '),url:u.source}));
    if (a.facade) row('Facade source',source({name:'Installation · reviewed '+a.facade.reviewed,url:a.facade.source}));
  };
}

export function lightDescription(spec,hasWindows=true,id) {
  spec = windowSpec(spec,id);
  const s = lightState(spec);
  const windows = !spec ? 'Window schedule unavailable' : spec.profile === 'dark' ? 'Interior lights off' :
    s.night <= .01 ? 'Daylight' : !hasWindows ? 'Interior glazing unmodeled' : 'Window lighting target '+Math.round(s.fraction*100)+'%';
  const floor = hasWindows && spec?.groundHours && s.night > .01 ? ' · ground floor '+Math.round(s.ground*100)+'%' : '';
  return windows + floor + (spec?.facade ? (s.facade && facadeGate(id)?.level !== 0 ? ' · facade lit' : ' · facade off') : '') +
    (spec ? ' · simulation'+(s.hoursApplied ? ' using mapped hours' : '') : '');
}

export function visibleObject(object) {
  for (let node=object; node; node=node.parent) if (!node.visible) return false;
  return true;
}

// Models may consist of several shared meshes. The hit always belongs to the logical object at the root.
export function movingFeature(hit) {
  for (let node=hit.object; node; node=node.parent) {
    if (node.userData.inspectMoving) return node.userData.inspectMoving(hit);
  }
  return null;
}
