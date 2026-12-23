import {Vector3} from 'three';

// A bus stays selectable when its detailed meshes give way to a shared
// instanced box. Work only on a click and use the rendered body sections.
export function nearbyTransit(bodies, camera, pointer, width, height, padding) {
  const a = new Vector3(), b = new Vector3();
  let best = null, score = Infinity;
  for (const body of bodies) {
    const {x,y,z,dx,dz,length} = body;
    const u = dx * length * .5, v = dz * length * .5;
    a.set(x-u,y+1.6,z-v).project(camera);
    b.set(x+u,y+1.6,z+v).project(camera);
    if (Math.abs(a.z)>1 || Math.abs(b.z)>1) continue;
    const ax=(a.x-pointer.x)*width/2, ay=(a.y-pointer.y)*height/2;
    const sx=(b.x-a.x)*width/2, sy=(b.y-a.y)*height/2;
    const size=sx*sx+sy*sy;
    if (size<25) continue;
    const t=Math.max(0,Math.min(1,-(sx*ax+sy*ay)/size));
    const dist=Math.hypot(ax+t*sx,ay+t*sy);
    const radius=Math.min(10,Math.sqrt(size)*1.5/length);
    if (dist>padding+radius || dist>=score) continue;
    score=dist;
    best={id:body.id,point:new Vector3(x+(2*t-1)*u,y+1.6,z+(2*t-1)*v)};
  }
  return best;
}

// Lock to the trip, never to the reusable render mesh or the route number. follow(subject) keeps the camera on anything else that
// moves (an aircraft): {id, label, anchor(out): its point now or null once it cannot be followed, distance, polar, azimuth, quiet, ended()}.
// `quiet`: the subject has its own control for the way out, so the button here stays away.
// At a fast clock it may cross kilometres in a second, so the camera moves with it exactly, from the start of the hand-over.
export function createRide({button, controls, camera, getTransit, reducedMotion, onStart}) {
  let trip = null, subject = null, route = '', following = false, approaching = false, token = 0, last;
  const point = new Vector3(), shift = new Vector3(), was = new Vector3();
  function anchor() {
    if (subject) return subject.anchor(point);
    if (!trip) return null;
    const body = getTransit()?.footprints().find(b=>b.id===trip);
    return body ? point.set(body.x,body.y+3.9,body.z) : null;
  }
  function paint() {
    // A subject has its own Follow button (on its card), so this one only offers the way out, if the card does not.
    button.hidden = subject ? !following || Boolean(subject.quiet) : !trip;
    const label = subject?.label ?? route;
    button.setAttribute('aria-pressed',String(following));
    button.textContent = following ? 'Stop following · '+label : 'Follow '+label;
  }
  function stop() {
    if (!following) return;
    token++;
    following = false;
    if (approaching) controls.cancelMotion();
    approaching = false;
    paint();
    const ended = subject?.ended;
    subject = null;
    ended?.();
  }
  function select(id) {
    stop();
    subject = null;
    const row = getTransit()?.index.byId.get(id);
    trip = row ? id : null;
    route = row?.[1] ?? '';
    paint();
  }
  function toggle() { return following ? stop() : start(); }
  function follow(next) {
    stop();
    trip = null;
    subject = next;
    return start();
  }
  async function start() {
    const target = anchor();
    if (!target) return select(null);
    const request = ++token;
    onStart();
    following = approaching = true;
    paint();
    const landed = await controls.flyTo({target, distance:subject?.distance ?? Math.min(115,Math.max(58,controls.getDistance())), polar:subject?.polar ?? .80,
      ...(Number.isFinite(subject?.azimuth) ? {azimuth:subject.azimuth} : {})},
      {instant:reducedMotion, duration:.65, track:anchor});
    if (request !== token) return;
    approaching = false;
    if (!landed) return stop();
    last = null;
    was.copy(controls.target);
  }
  function frame(now) {
    if (!following || approaching) return;
    if (controls.busy()) return stop();
    const target = anchor();
    // A vehicle that jumps is another one; an aircraft is known by its own clockwork and cannot be mistaken.
    if (!target || !subject && target.distanceTo(controls.target)>160) return stop();
    // Translate both ends by the same amount, as in the survey camera.
    // Smooth the 25 Hz vehicle samples without locking the viewing angle.
    const dt = last == null ? 16 : Math.max(0,now-last);
    last = now;
    // An aircraft has no samples to smooth: only what the hand-over left is eased away.
    const share = reducedMotion ? 1 : 1-Math.exp(-dt/105);
    if (subject) {
      shift.subVectors(target,was);
      was.copy(target).sub(controls.target).sub(shift).multiplyScalar(share);
      shift.add(was);
      was.copy(target);
    } else shift.subVectors(target,controls.target).multiplyScalar(share);
    if (shift.lengthSq()<1e-6) return;
    controls.target.add(shift);
    camera.position.add(shift);
  }
  button.addEventListener('click',toggle);
  controls.addEventListener('input',stop);
  window.addEventListener('keydown',e=>{ if(e.key==='Escape') stop(); });
  return {select,follow,anchor,frame,stop,get following() { return following ? subject?.id ?? trip : null; }};
}
