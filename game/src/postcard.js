import * as T from 'three';
import {SCAN_GLSL, SCAN_EDGE_GLSL} from './building-scan.js';

// A landmark wider than it is tall (a palace, a castle) stands whole from the first frame: `radius` is the reach of its
// own footprint (harness/presentation.py). A board without it keeps the circle of a tower.
export const keepRadius = ({height_m, radius_m = 0}) => Math.max(14, .62*height_m, radius_m ? radius_m + 2 : 0);

// The game draws its own terrain, landmark and buildings. Distance only schedules
// the usual half-second facade scan. Nothing is drawn between the buildings.
function revealBuildings(center, keep, night) {
  const materials=new Map(), changed=[];
  const clock={value:-1};
  const uniforms={openingTime:clock,openingNight:{value:night?1:0},
    openingCentre:{value:center},openingKeep:{value:keep}};
  function variant(source) {
    if (materials.has(source)) return materials.get(source);
    const m=source.clone();
    m.customProgramCacheKey=()=>source.customProgramCacheKey()+'-opening-reveal-1';
    m.onBeforeCompile=(shader,renderer)=>{
      source.onBeforeCompile(shader,renderer);
      Object.assign(shader.uniforms,uniforms);
      shader.vertexShader='varying vec3 openingWorld;\n'+shader.vertexShader.replace('#include <project_vertex>',
        '#include <project_vertex>\nopeningWorld=(modelMatrix*vec4(transformed,1.)).xyz;');
      const phase=shader.fragmentShader.includes('float scanPhase(')?'':SCAN_GLSL;
      const edge=shader.fragmentShader.includes('vec3 buildingScanEdge(')?'':SCAN_EDGE_GLSL;
      shader.fragmentShader=phase+edge+`
        varying vec3 openingWorld;
        uniform vec2 openingCentre;
        uniform float openingKeep, openingTime, openingNight;
      `+shader.fragmentShader.replace('#include <clipping_planes_fragment>',`
        #include <clipping_planes_fragment>
        float d=distance(openingWorld.xz,openingCentre);
        float openingEdge=1.;
        if (d>openingKeep) {
          // The centre spreads more slowly than the suburbs. Keep neighbours
          // slightly staggered without a visible radial boundary on the ground.
          float delay=2.6*d/(d+650.);
          // A continuous local datum keeps the diagonal scan bounded in distant
          // districts without cutting a roof at an arbitrary cell boundary.
          vec2 delta=openingWorld.xz-openingCentre;
          vec2 local=delta*inversesqrt(vec2(1.)+delta*delta/(150.*150.));
          vec2 offset=openingWorld.xz-local;
          float datum=.07*(offset.x+offset.y);
          float fraction=clamp(scanPhase(openingWorld,datum),.01,.99);
          openingEdge=(openingTime-delay)/.5-fraction;
          if(openingEdge<0.) discard;
        }
      `).replace('#include <emissivemap_fragment>',`
        #include <emissivemap_fragment>
        totalEmissiveRadiance+=buildingScanEdge(openingEdge,openingNight,1.);
      `);
    };
    materials.set(source,m);
    return m;
  }
  function apply(mesh) {
    if(!mesh?.visible || !mesh.isMesh) return;
    const source=mesh.material;
    changed.push(mesh,source);
    mesh.material=Array.isArray(source)?source.map(variant):variant(source);
  }
  function restore() {
    for(let i=0;i<changed.length;i+=2) changed[i].material=changed[i+1];
    changed.length=0;
  }
  return {clock,apply,restore,dispose(){
    restore();
    for(const material of materials.values()) material.dispose();
    materials.clear();
  }};
}

// Ease out of the pullback, starting with a small but nonzero velocity.
export function liftProgress(seconds) {
  const x = T.MathUtils.clamp(seconds / 2.5, 0, 1);
  return .11*x*(2-x) + .89*T.MathUtils.smootherstep(x,0,1);
}

export function postcard(state,world,streaming,datum,hour) {
  const {study:s,landmark:lm}=state.settings.shots[state.index];
  const w=innerWidth,h=innerHeight,phone=w<h;
  const [x,z]=streaming.model.project([lm.lon,lm.lat]);
  const y=lm.ground_m-datum,night=hour>=21||hour<5;
  const angle=s.bearing*Math.PI/180;
  const dist=s.distance*lm.height_m*(phone?1.09:1);
  const eye=new T.Vector3(x+dist*Math.sin(angle),y+s.eye*lm.height_m,z-dist*Math.cos(angle));
  const aim=new T.Vector3(x,y+s.aim*lm.height_m,z);
  const flat=lm.visible_height_m<lm.height_m*1.35;
  const openingPose=new T.Matrix4().lookAt(eye,aim,new T.Vector3(0,1,0)).setPosition(eye);
  const planes=state.lines.map(({canvas,width,height,y},i)=>{
    const depth=dist*(i===0?1.95:(flat ? .135:.42));
    const texture=new T.CanvasTexture(canvas);
    texture.colorSpace=T.SRGBColorSpace;
    texture.anisotropy=2;
    const span=2*depth*Math.tan(42*Math.PI/360);
    const mesh=new T.Mesh(new T.PlaneGeometry(span*w/h*width,span*height),
      new T.MeshBasicMaterial({map:texture,transparent:true,depthWrite:false,toneMapped:false}));
    mesh.position.set(-s.offset*span*w/h,(.5-y)*span,-depth).applyMatrix4(openingPose);
    mesh.quaternion.setFromRotationMatrix(openingPose);
    world.add(mesh);
    return mesh;
  });

  const greeting=planes[1],nearDistance=eye.distanceTo(greeting.position);
  let titleScale=1;
  const reveal=revealBuildings(new T.Vector2(x,z),keepRadius(lm),night);
  let backdrop=null;
  const homePosition=new T.Vector3(),homeRotation=new T.Quaternion(),direction=new T.Vector3();
  const target=new T.Vector3(x,y+lm.height_m*.42,z);
  const from=new T.Spherical().setFromVector3(eye.clone().sub(aim));
  const to=new T.Spherical(),path=new T.Spherical(),focus=new T.Vector3();
  const smooth=T.MathUtils.smootherstep;
  let start=null,active=false,warmed=false,greetingScale=1;
  function before(view,massing) {
    const now=performance.now();
    const records=streaming.manager.loaded();
    if(start===null) {
      // Never replace a missing tower with a stand-in. Wait for its actual tile.
      const found=records.some(r=>r.displayed && r.result?.buildingFeatures?.some(b=>b.id===lm.target));
      if(!found) {
        state.waitStart??=now;
        if (now-state.waitStart>1800) { state.end(false); return; }
        for(const m of planes)m.visible=false;
        return;
      }
      if (warmed) {
        start=now;
        const scales=state.begin();
        planes[0].scale.setScalar(scales[0]);
        titleScale=scales[0];
        greetingScale=scales[1];
        state.cover.style.transition='opacity .26s ease';
        state.cover.style.opacity='0';
      }
      warmed=true;
      planes.forEach(m=>{m.visible=true;});
    }
    const t=start===null?0:(now-start)*.001,scan=t-2.46;
    if(scan>3.1 || Math.abs(innerWidth/innerHeight-w/h)>.22){state.end();return;}
    active=true;
    homePosition.copy(view.position);
    homeRotation.copy(view.quaternion);
    const up=liftProgress(state.settings.framed ? Math.max(0, t-.55)*1.28 : t);
    const pan=smooth(scan,.25,1.96);
    direction.set(0,0,1).applyQuaternion(homeRotation);
    const range=homePosition.distanceTo(target);
    // Orbit a fixed landmark as the radius increases, then drift to the home target.
    to.setFromVector3(direction);
    path.radius=from.radius*Math.pow(range/from.radius,up);
    path.phi=T.MathUtils.lerp(from.phi,to.phi,up);
    const turn=to.theta-from.theta;
    path.theta=from.theta+Math.atan2(Math.sin(turn),Math.cos(turn))*up;
    focus.lerpVectors(aim,target,up);
    if(pan>0) focus.lerp(direction.multiplyScalar(-range).add(homePosition),pan);
    view.position.setFromSpherical(path).add(focus);
    view.lookAt(focus);
    view.setViewOffset(w,h,-s.offset*w*(1-up),0,w,h);
    view.updateMatrixWorld();
    // Keep both lines in world space for almost the entire climb. The near
    // greeting recedes first, then the city name clears as the scan begins.
    planes[0].material.opacity=1-smooth(t,2.04,2.56);
    // Ease the perspective shrink of the closest type without moving its anchor.
    greeting.scale.setScalar(greetingScale*Math.sqrt(view.position.distanceTo(greeting.position)/nearDistance));
    if (state.settings.framed) {
      // District cameras can turn through a large angle. Keep the two lines readable
      // during that turn while the landmark still occludes the more distant title.
      planes.forEach((plane,i) => {
        const depth=dist*(i===0?1.95:(flat ? .135:.42));
        const span=2*depth*Math.tan(42*Math.PI/360);
        const y=state.lines[i].y+(i ? .065 : -.06)*up;
        plane.position.set(-s.offset*span*w/h*(1-up),(.5-y)*span,-depth)
          .applyQuaternion(view.quaternion).add(view.position);
        plane.quaternion.copy(view.quaternion);
        plane.scale.setScalar((i ? greetingScale : titleScale)*(1-.35*up));
      });
    }
    greeting.material.opacity=1-smooth(t,1.90,2.44);
    const phase=scan>=0?'scan':t>=.4?'lift':'tower';
    if(start!==null && state.phase!==phase){state.phase=phase;performance.mark('postcard-'+phase);}
    reveal.clock.value=scan;
    for(const r of records) if(r.displayed || r.fadingOn || r.result?.group?.visible) {
      for(const m of r.result?.buildingBatches??[]) reveal.apply(m);
      // Merged parent geometry has no individual feature or batch list.
      if(r.entry.parent) for(const m of r.result.group.children) {
        if(m.userData.mergedBuilding) reveal.apply(m);
      }
    }
    for(const m of massing?.group.children??[]) if(m.isMesh && !m.name.includes('canopy'))reveal.apply(m);
    backdrop??=world.getObjectByName('Base building backdrop');
    reveal.apply(backdrop);
  }
  function after(view) {
    if(!active)return;
    active=false;
    reveal.restore();
    view.position.copy(homePosition);
    view.quaternion.copy(homeRotation);
    view.clearViewOffset();
    view.updateMatrixWorld();
  }
  return {before,after,dispose(){
    reveal.dispose();
    for(const m of planes){
      world.remove(m);m.geometry.dispose();m.material.map?.dispose();m.material.dispose();
    }
  }};
}
