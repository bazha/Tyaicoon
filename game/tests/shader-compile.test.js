import {strict as assert} from 'node:assert';
import {test} from 'node:test';
import {answerFirst, loadingOver} from '../src/turns.js';
import {installShaderCompile} from '../src/shader-compile.js';

function setup() {
  const scene = {};
  const material = {};
  const properties = new Map();
  const renderer = {
    info: {programs: []}, properties,
    getContext: () => ({isContextLost: () => false}),
    compile: () => new Set([material]),
  };
  const programs = new Map();
  properties.set(material, {programs});
  return {renderer, scene, material, programs};
}

test('evicted materials and deleted programs leave an in-flight compile without a stale GL query', async () => {
  const {renderer, scene, material, programs} = setup();
  let polls = 0;
  const program = {program: {}, isReady: () => { polls++; return false; }};
  programs.set('original', program);
  installShaderCompile(renderer, {onTimeout: () => assert.fail('Eviction should end the wait')});
  const waiting = renderer.compileAsync(scene);
  renderer.properties.delete(material);
  program.program = undefined;
  assert.equal(await waiting, scene);
  assert.equal(polls, 1);
});

test('context replacement or tile eviction releases pending live programs', async () => {
  for (const replaceCache of [true, false]) {
    const {renderer, scene, programs} = setup();
    let polls = 0, current = true;
    programs.set('shared', {program: {}, isReady: () => { polls++; return false; }});
    installShaderCompile(renderer, {onTimeout: () => assert.fail('Cancellation should end the wait')});
    const waiting = renderer.compileAsync(scene, null, null, () => current);
    if (replaceCache) renderer.info.programs = [];
    else current = false;
    assert.equal(await waiting, scene);
    assert.equal(polls, 1);
  }
});

test('a shader timeout ends polling even when the program remains alive', async () => {
  const {renderer, scene, programs} = setup();
  let polls = 0, timeouts = 0;
  programs.set('never ready', {program: {}, isReady: () => { polls++; return false; }});
  installShaderCompile(renderer, {waitMs: 15, onTimeout: () => { timeouts++; }});
  assert.equal(await renderer.compileAsync(scene), scene);
  const pollsAtTimeout = polls;
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.ok(pollsAtTimeout >= 1);
  assert.equal(timeouts, 1);
  assert.equal(polls, pollsAtTimeout);
});

test('a compile waits for captured program variants even when the material switches', async () => {
  const {renderer, scene, programs} = setup();
  let polls = 0;
  programs.set('original', {program: {}, isReady: () => ++polls === 2});
  programs.set('fade', {program: {}, isReady: () => true});
  installShaderCompile(renderer);
  const waiting = renderer.compileAsync(scene);
  programs.set('original', {program: {}, isReady: () => assert.fail('A later compile replaced the program')});
  assert.equal(await waiting, scene);
  assert.equal(polls, 2);
});


test('linked GPU programs are deleted immediately and linking programs wait for completion', {timeout: 1000}, async () => {
  const {renderer} = setup();
  const ready = {};
  const pending = {};
  const status = new Map([[ready, true], [pending, false]]);
  const deleted = [];
  let released;
  const release = new Promise(resolve => { released = resolve; });
  const gl = {
    canvas: new EventTarget(),
    isContextLost: () => false,
    getExtension: () => ({COMPLETION_STATUS_KHR: 0x91B1}),
    getProgramParameter: (program, param) => {
      assert.equal(param, 0x91B1);
      assert.ok(!deleted.includes(program));
      return status.get(program);
    },
    deleteProgram(program) {
      deleted.push(program);
      if (program === pending) released();
    },
  };
  renderer.getContext = () => gl;
  installShaderCompile(renderer);
  gl.deleteProgram(pending);
  gl.deleteProgram(pending);
  gl.deleteProgram(ready);
  assert.deepEqual(deleted, [ready]);
  status.set(pending, true);
  await release;
  assert.deepEqual(deleted, [ready, pending]);
});

test('context loss drops old handles and restored contexts without the extension delete normally', async () => {
  const {renderer} = setup();
  const oldProgram = {}, newProgram = {};
  const deleted = [];
  let restored = false;
  let checks = 0;
  const gl = {
    canvas: new EventTarget(),
    isContextLost: () => false,
    getExtension: () => restored ? null : {COMPLETION_STATUS_KHR: 0x91B1},
    getProgramParameter: program => {
      assert.equal(program, oldProgram);
      checks++;
      return false;
    },
    deleteProgram: program => deleted.push(program),
  };
  renderer.getContext = () => gl;
  installShaderCompile(renderer);
  gl.deleteProgram(oldProgram);
  gl.canvas.dispatchEvent(new Event('webglcontextlost'));
  restored = true;
  gl.canvas.dispatchEvent(new Event('webglcontextrestored'));
  gl.deleteProgram(newProgram);
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.deepEqual(deleted, [newProgram]);
  assert.equal(checks, 1);
});

// Safari after a GPU process restart never reports programs as linked. A program that timed out once stayed
// "not ready" for every later tile, so each tile waited the whole timeout again (REPORT.md section 26).
test('after one shader timeout, later compiles do not wait for completion again', async () => {
  const {renderer, scene, programs} = setup();
  let timeouts = 0;
  programs.set('never ready', {program: {}, isReady: () => false});
  installShaderCompile(renderer, {waitMs: 40, onTimeout: () => { timeouts++; }});
  await renderer.compileAsync(scene);
  assert.equal(timeouts, 1);
  const started = performance.now();
  assert.equal(await renderer.compileAsync(scene), scene);
  assert.ok(performance.now() - started < 20, 'the second compile should not wait out the timeout');
  assert.equal(timeouts, 1);
});

test('in turns a compile asks its programs for their uniforms before the first draw, but none that is gone', async () => {
  const {renderer, scene, programs} = setup();
  const asked = [];
  for (const name of ['walls', 'roofs', 'gone']) {
    programs.set(name, {program: name === 'gone' ? undefined : {}, isReady: () => true, getUniforms: () => { asked.push(name); }});
  }
  installShaderCompile(renderer);
  await renderer.compileAsync(scene);
  assert.deepEqual(asked, []);   // a capture leaves them to the first draw
  answerFirst(new EventTarget());
  await renderer.compileAsync(scene);
  assert.deepEqual(asked, ['walls', 'roofs']);
  loadingOver();
  await renderer.compileAsync(scene);
  assert.deepEqual(asked, ['walls', 'roofs']);   // a tile of a later pan leaves them to its first draw again
});
