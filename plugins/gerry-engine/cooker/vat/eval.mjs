/**
 * Float64 Linear Blend Skinning (LBS) & Animation Clip Evaluator for VAT baking.
 *
 * Implements:
 * - Hierarchical TRS animation evaluation (`LINEAR` lerp/slerp & `STEP`) in IEEE-754 float64
 * - Root-motion measurement and stripping (`strip-xz`, `strip-xyz`, `keep`) incl. Y-yaw removal
 * - `p = sum_j w_j * (J_j(t) * IBM_j) * p_bind` (RTR4 §4.4)
 * - Loop-seam validation (`<= 5 mm`, or `--force-loop` 10% tail crossfade)
 * - Animated `cullRadius` computation across all baked frames
 */
import { composeTrsMat4F64, mulMat4F64 } from '../gltf/read-glb.mjs';

function slerpQuatF64(q0, q1, t) {
  let ax = q0[0], ay = q0[1], az = q0[2], aw = q0[3];
  const l0 = Math.hypot(ax, ay, az, aw) || 1;
  ax /= l0; ay /= l0; az /= l0; aw /= l0;

  let bx = q1[0], by = q1[1], bz = q1[2], bw = q1[3];
  const l1 = Math.hypot(bx, by, bz, bw) || 1;
  bx /= l1; by /= l1; bz /= l1; bw /= l1;

  let dot = ax * bx + ay * by + az * bz + aw * bw;
  if (dot < 0) {
    dot = -dot;
    bx = -bx; by = -by; bz = -bz; bw = -bw;
  }

  let rx, ry, rz, rw;
  if (dot > 0.999995) {
    rx = ax + t * (bx - ax);
    ry = ay + t * (by - ay);
    rz = az + t * (bz - az);
    rw = aw + t * (bw - aw);
  } else {
    const clampedDot = Math.min(1, Math.max(-1, dot));
    const theta = Math.acos(clampedDot);
    const sinTheta = Math.sin(theta);
    const w0 = Math.sin((1 - t) * theta) / sinTheta;
    const w1 = Math.sin(t * theta) / sinTheta;
    rx = w0 * ax + w1 * bx;
    ry = w0 * ay + w1 * by;
    rz = w0 * az + w1 * bz;
    rw = w0 * aw + w1 * bw;
  }

  const len = Math.hypot(rx, ry, rz, rw) || 1;
  return [rx / len, ry / len, rz / len, rw / len];
}

function sampleSampler(sampler, timeSec) {
  const times = sampler.input;
  const values = sampler.output;
  const comp = sampler.componentCount;
  const n = times.length;

  if (n === 1 || timeSec <= times[0]) {
    const out = new Array(comp);
    for (let c = 0; c < comp; c++) out[c] = values[c];
    return out;
  }
  if (timeSec >= times[n - 1]) {
    const base = (n - 1) * comp;
    const out = new Array(comp);
    for (let c = 0; c < comp; c++) out[c] = values[base + c];
    return out;
  }

  // Binary search for segment [i, i+1] where times[i] <= timeSec < times[i+1]
  let lo = 0;
  let hi = n - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (times[mid] <= timeSec) lo = mid;
    else hi = mid;
  }

  if (sampler.interpolation === 'STEP') {
    const base = lo * comp;
    const out = new Array(comp);
    for (let c = 0; c < comp; c++) out[c] = values[base + c];
    return out;
  }

  const t0 = times[lo];
  const t1 = times[lo + 1];
  const span = t1 - t0;
  const u = span > 1e-12 ? (timeSec - t0) / span : 0;

  const b0 = lo * comp;
  const b1 = (lo + 1) * comp;
  if (comp === 4) {
    return slerpQuatF64(
      [values[b0], values[b0 + 1], values[b0 + 2], values[b0 + 3]],
      [values[b1], values[b1 + 1], values[b1 + 2], values[b1 + 3]],
      u,
    );
  }
  const out = new Array(comp);
  for (let c = 0; c < comp; c++) {
    out[c] = values[b0 + c] + u * (values[b1 + c] - values[b0 + c]);
  }
  return out;
}

function invertAffineMat4F64(m) {
  const a00 = m[0], a01 = m[4], a02 = m[8], tx = m[12];
  const a10 = m[1], a11 = m[5], a12 = m[9], ty = m[13];
  const a20 = m[2], a21 = m[6], a22 = m[10], tz = m[14];

  const c00 = a11 * a22 - a12 * a21;
  const c01 = -(a10 * a22 - a12 * a20);
  const c02 = a10 * a21 - a11 * a20;
  const c10 = -(a01 * a22 - a02 * a21);
  const c11 = a00 * a22 - a02 * a20;
  const c12 = -(a00 * a21 - a01 * a20);
  const c20 = a01 * a12 - a02 * a11;
  const c21 = -(a00 * a12 - a02 * a10);
  const c22 = a00 * a11 - a01 * a10;

  const det = a00 * c00 + a01 * c01 + a02 * c02;
  if (Math.abs(det) <= 1e-14) {
    throw new Error('Singular matrix encountered while inverting mesh/joint transform.');
  }
  const invDet = 1 / det;

  const r00 = c00 * invDet, r01 = c10 * invDet, r02 = c20 * invDet;
  const r10 = c01 * invDet, r11 = c11 * invDet, r12 = c21 * invDet;
  const r20 = c02 * invDet, r21 = c12 * invDet, r22 = c22 * invDet;

  const out = new Float64Array(16);
  out[0] = r00; out[1] = r10; out[2] = r20; out[3] = 0;
  out[4] = r01; out[5] = r11; out[6] = r21; out[7] = 0;
  out[8] = r02; out[9] = r12; out[10] = r22; out[11] = 0;
  out[12] = -(r00 * tx + r01 * ty + r02 * tz);
  out[13] = -(r10 * tx + r11 * ty + r12 * tz);
  out[14] = -(r20 * tx + r21 * ty + r22 * tz);
  out[15] = 1;
  return out;
}

function quatFromMat4Rotation(m) {
  const sx = Math.hypot(m[0], m[1], m[2]) || 1;
  const sy = Math.hypot(m[4], m[5], m[6]) || 1;
  const sz = Math.hypot(m[8], m[9], m[10]) || 1;
  const r00 = m[0] / sx, r10 = m[1] / sx, r20 = m[2] / sx;
  const r01 = m[4] / sy, r11 = m[5] / sy, r21 = m[6] / sy;
  const r02 = m[8] / sz, r12 = m[9] / sz, r22 = m[10] / sz;

  const trace = r00 + r11 + r22;
  let qx, qy, qz, qw;
  if (trace > 0) {
    const s = 0.5 / Math.sqrt(trace + 1);
    qw = 0.25 / s;
    qx = (r21 - r12) * s;
    qy = (r02 - r20) * s;
    qz = (r10 - r01) * s;
  } else if (r00 > r11 && r00 > r22) {
    const s = 2 * Math.sqrt(Math.max(0, 1 + r00 - r11 - r22));
    qw = (r21 - r12) / s;
    qx = 0.25 * s;
    qy = (r01 + r10) / s;
    qz = (r02 + r20) / s;
  } else if (r11 > r22) {
    const s = 2 * Math.sqrt(Math.max(0, 1 + r11 - r00 - r22));
    qw = (r02 - r20) / s;
    qx = (r01 + r10) / s;
    qy = 0.25 * s;
    qz = (r12 + r21) / s;
  } else {
    const s = 2 * Math.sqrt(Math.max(0, 1 + r22 - r00 - r11));
    qw = (r10 - r01) / s;
    qx = (r02 + r20) / s;
    qy = (r12 + r21) / s;
    qz = 0.25 * s;
  }
  const len = Math.hypot(qx, qy, qz, qw) || 1;
  return [qx / len, qy / len, qz / len, qw / len];
}

function mulQuat(a, b) {
  const ax = a[0], ay = a[1], az = a[2], aw = a[3];
  const bx = b[0], by = b[1], bz = b[2], bw = b[3];
  return [
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
    aw * bw - ax * bx - ay * by - az * bz,
  ];
}

function buildRotationMat4F64(q) {
  return composeTrsMat4F64([0, 0, 0], q, [1, 1, 1]);
}

function findRootJoint(glb, skin) {
  const jointSet = new Set(skin.joints);
  for (const jIdx of skin.joints) {
    let p = glb.nodes[jIdx].parentIndex;
    let hasJointAncestor = false;
    while (p !== -1) {
      if (jointSet.has(p)) {
        hasJointAncestor = true;
        break;
      }
      p = glb.nodes[p].parentIndex;
    }
    if (!hasJointAncestor) {
      return jIdx;
    }
  }
  return skin.joints[0];
}

function collectSubtreeNodes(glb, rootIdx) {
  const set = new Set();
  const stack = [rootIdx];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (set.has(cur)) continue;
    set.add(cur);
    for (const child of glb.nodes[cur].children) {
      stack.push(child);
    }
  }
  return set;
}

function evaluateNodeWorldsAtTime(glb, channelMap, timeSec) {
  const nNodes = glb.nodes.length;
  const localMats = new Array(nNodes);
  for (let i = 0; i < nNodes; i++) {
    const node = glb.nodes[i];
    const ch = channelMap?.get(i);
    if (!ch) {
      localMats[i] = node.localMatrix;
    } else {
      const t = ch.translation ? sampleSampler(ch.translation, timeSec) : node.translation;
      const r = ch.rotation ? sampleSampler(ch.rotation, timeSec) : node.rotation;
      const s = ch.scale ? sampleSampler(ch.scale, timeSec) : node.scale;
      localMats[i] = composeTrsMat4F64(t, r, s);
    }
  }

  const worldMats = new Array(nNodes);
  const visited = new Uint8Array(nNodes);
  const ident = new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

  function visit(idx, parentWorld) {
    worldMats[idx] = mulMat4F64(parentWorld, localMats[idx]);
    visited[idx] = 1;
    for (const child of glb.nodes[idx].children) {
      visit(child, worldMats[idx]);
    }
  }

  for (const rootIdx of glb.sceneNodeIndices) {
    if (!visited[rootIdx]) visit(rootIdx, ident);
  }
  for (let i = 0; i < nNodes; i++) {
    if (!visited[i] && glb.nodes[i].parentIndex === -1) {
      visit(i, ident);
    }
  }
  return worldMats;
}

/**
 * Evaluates all requested animation clips in float64 using Linear Blend Skinning.
 */
export function evaluateVatAnimationClips(params) {
  const {
    glb,
    meshNodeIndex,
    skin,
    orderedBindPositions,
    orderedBindNormals,
    orderedJoints,
    orderedWeights,
    dequantisedBindPos,
    clipsSpec,
    fpsMap,
    defaultFps,
    rootMotionMode,
    eventsByClip,
    forceLoop,
  } = params;

  const warnings = [];
  const V = orderedBindPositions.length / 3;

  if (skin.joints.length > 255) {
    throw new Error(
      `Skeleton joint count (${skin.joints.length}) exceeds VAT maximum (255).`,
    );
  }

  // Validate joint indices & renormalize skin weights cleanly in f64
  const normalizedWeights = new Float64Array(V * 4);
  let renormalizedWarnCount = 0;
  for (let v = 0; v < V; v++) {
    let sum = 0;
    for (let k = 0; k < 4; k++) {
      const j = orderedJoints[v * 4 + k];
      const w = orderedWeights[v * 4 + k];
      if (j >= skin.joints.length) {
        throw new Error(`Vertex ${v} references out-of-bounds joint index ${j} (joints=${skin.joints.length}).`);
      }
      if (!Number.isFinite(w) || w < -1e-4) {
        throw new Error(`Vertex ${v} has invalid skin weight ${w}.`);
      }
      const clampedW = w < 0 ? 0 : w;
      normalizedWeights[v * 4 + k] = clampedW;
      sum += clampedW;
    }
    if (sum < 1e-6) {
      throw new Error(`Vertex ${v} has zero total skin weight.`);
    }
    if (Math.abs(sum - 1) > 1e-3) {
      renormalizedWarnCount++;
    }
    for (let k = 0; k < 4; k++) {
      normalizedWeights[v * 4 + k] /= sum;
    }
  }
  if (renormalizedWarnCount > 0) {
    warnings.push(
      `Renormalized skin weights with |sum - 1| > 1e-3 on ${renormalizedWarnCount} vertex/vertices.`,
    );
  }

  // Validate uniform scale in bind pose on skin joints
  for (let j = 0; j < skin.joints.length; j++) {
    const jNode = glb.nodes[skin.joints[j]];
    const s = jNode.scale;
    const minS = Math.min(Math.abs(s[0]), Math.abs(s[1]), Math.abs(s[2]));
    const maxS = Math.max(Math.abs(s[0]), Math.abs(s[1]), Math.abs(s[2]));
    if (minS < 1e-6 || maxS / minS > 1.005) {
      warnings.push(
        `Joint '${jNode.name}' has non-uniform bind scale [${s.join(', ')}]; VAT expects uniform joint scale.`,
      );
    }
  }

  const rootJointIdx = findRootJoint(glb, skin);
  const rootSubtree = collectSubtreeNodes(glb, rootJointIdx);
  const bindWorldMats = evaluateNodeWorldsAtTime(glb, null, 0);
  const rootBindWorld = bindWorldMats[rootJointIdx];
  const rootBindPos = [rootBindWorld[12], rootBindWorld[13], rootBindWorld[14]];
  const rootBindQuat = quatFromMat4Rotation(rootBindWorld);
  const rootBindQuatConj = [
    -rootBindQuat[0],
    -rootBindQuat[1],
    -rootBindQuat[2],
    rootBindQuat[3],
  ];

  // Index animations by name
  const animByName = new Map();
  for (const anim of glb.animations) {
    animByName.set(anim.name, anim);
  }

  function evaluatePoseAtTime(channelMap, timeSec) {
    const worldMats = evaluateNodeWorldsAtTime(glb, channelMap, timeSec);
    const meshInvWorld = invertAffineMat4F64(worldMats[meshNodeIndex]);

    const rWorld = worldMats[rootJointIdx];
    const rPos = [rWorld[12], rWorld[13], rWorld[14]];
    const rQuat = quatFromMat4Rotation(rWorld);

    // Build root-motion stripping adjustment in world space
    let stripMat = null;
    if (rootMotionMode === 'strip-xz' || rootMotionMode === 'strip-xyz') {
      const dx = rPos[0] - rootBindPos[0];
      const dy = rootMotionMode === 'strip-xyz' ? rPos[1] - rootBindPos[1] : 0;
      const dz = rPos[2] - rootBindPos[2];

      const qRel = mulQuat(rQuat, rootBindQuatConj);
      // Extract Y-axis twist component for yaw cancellation
      const twistLen = Math.hypot(qRel[1], qRel[3]);
      let invYawMat;
      if (twistLen > 1e-8) {
        const qInvYaw = [0, -qRel[1] / twistLen, 0, qRel[3] / twistLen];
        invYawMat = buildRotationMat4F64(qInvYaw);
      } else {
        invYawMat = new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
      }

      // World adjustment around pivot rPos: translate(-rPos) -> rotate(invYaw) -> translate(rPos - dT)
      const targetPivotX = rPos[0] - dx;
      const targetPivotY = rPos[1] - dy;
      const targetPivotZ = rPos[2] - dz;
      stripMat = new Float64Array(invYawMat);
      stripMat[12] =
        targetPivotX -
        (invYawMat[0] * rPos[0] + invYawMat[4] * rPos[1] + invYawMat[8] * rPos[2]);
      stripMat[13] =
        targetPivotY -
        (invYawMat[1] * rPos[0] + invYawMat[5] * rPos[1] + invYawMat[9] * rPos[2]);
      stripMat[14] =
        targetPivotZ -
        (invYawMat[2] * rPos[0] + invYawMat[6] * rPos[1] + invYawMat[10] * rPos[2]);
    }

    // Compute skin palette J_j(t) * IBM_j in mesh local space
    const skinMatrices = new Array(skin.joints.length);
    for (let j = 0; j < skin.joints.length; j++) {
      const jointNodeIdx = skin.joints[j];
      let jWorld = worldMats[jointNodeIdx];
      if (stripMat && rootSubtree.has(jointNodeIdx)) {
        jWorld = mulMat4F64(stripMat, jWorld);
      }
      const meshLocalJoint = mulMat4F64(meshInvWorld, jWorld);
      const ibm = skin.inverseBindMatrices.subarray(j * 16, j * 16 + 16);
      skinMatrices[j] = mulMat4F64(meshLocalJoint, ibm);
    }

    const bakedPos = new Float64Array(V * 3);
    const bakedNrm = new Float64Array(V * 3);

    for (let v = 0; v < V; v++) {
      const bx = orderedBindPositions[v * 3];
      const by = orderedBindPositions[v * 3 + 1];
      const bz = orderedBindPositions[v * 3 + 2];

      let m00 = 0, m01 = 0, m02 = 0, m03 = 0;
      let m10 = 0, m11 = 0, m12 = 0, m13 = 0;
      let m20 = 0, m21 = 0, m22 = 0, m23 = 0;

      for (let k = 0; k < 4; k++) {
        const w = normalizedWeights[v * 4 + k];
        if (w === 0) continue;
        const sm = skinMatrices[orderedJoints[v * 4 + k]];
        m00 += w * sm[0]; m01 += w * sm[4]; m02 += w * sm[8]; m03 += w * sm[12];
        m10 += w * sm[1]; m11 += w * sm[5]; m12 += w * sm[9]; m13 += w * sm[13];
        m20 += w * sm[2]; m21 += w * sm[6]; m22 += w * sm[10]; m23 += w * sm[14];
      }

      const px = m00 * bx + m01 * by + m02 * bz + m03;
      const py = m10 * bx + m11 * by + m12 * bz + m13;
      const pz = m20 * bx + m21 * by + m22 * bz + m23;
      if (!Number.isFinite(px) || !Number.isFinite(py) || !Number.isFinite(pz)) {
        throw new Error(`Non-finite LBS vertex position at vertex ${v}, time ${timeSec}s.`);
      }
      bakedPos[v * 3] = px;
      bakedPos[v * 3 + 1] = py;
      bakedPos[v * 3 + 2] = pz;

      // Cofactor (transpose of adjugate) of 3x3 for exact normal transform under uniform/non-uniform scale
      const nbx = orderedBindNormals[v * 3];
      const nby = orderedBindNormals[v * 3 + 1];
      const nbz = orderedBindNormals[v * 3 + 2];

      const c00 = m11 * m22 - m12 * m21;
      const c01 = -(m10 * m22 - m12 * m20);
      const c02 = m10 * m21 - m11 * m20;
      const c10 = -(m01 * m22 - m02 * m21);
      const c11 = m00 * m22 - m02 * m20;
      const c12 = -(m00 * m21 - m01 * m20);
      const c20 = m01 * m12 - m02 * m11;
      const c21 = -(m00 * m12 - m02 * m10);
      const c22 = m00 * m11 - m01 * m10;

      let nx = c00 * nbx + c01 * nby + c02 * nbz;
      let ny = c10 * nbx + c11 * nby + c12 * nbz;
      let nz = c20 * nbx + c21 * nby + c22 * nbz;
      const nLen = Math.hypot(nx, ny, nz);
      if (nLen > 1e-12) {
        nx /= nLen; ny /= nLen; nz /= nLen;
      } else {
        nx = nbx; ny = nby; nz = nbz;
      }
      bakedNrm[v * 3] = nx;
      bakedNrm[v * 3 + 1] = ny;
      bakedNrm[v * 3 + 2] = nz;
    }

    return { bakedPos, bakedNrm, rawRootPos: rPos };
  }

  const clipMeta = [];
  const allPosDeltas = []; // Float64Array per frame (V * 3)
  const allNormals = []; // Float64Array per frame (V * 3)
  let totalFrames = 0;
  let cullRadius = 0;

  for (let clipId = 0; clipId < clipsSpec.length; clipId++) {
    const spec = clipsSpec[clipId];
    const anim = animByName.get(spec.name);
    if (!anim) {
      throw new Error(
        `Clip '${spec.name}' requested in --clips was not found in GLB animations [${glb.animations.map((a) => a.name).join(', ')}].`,
      );
    }

    const clipFps = fpsMap.get(spec.name) ?? defaultFps;
    if (!Number.isFinite(clipFps) || clipFps <= 0) {
      throw new Error(`Invalid fps (${clipFps}) for clip '${spec.name}'.`);
    }

    const channelMap = new Map();
    let maxTime = 0;
    for (const ch of anim.channels) {
      const smp = anim.samplers[ch.samplerIndex];
      const lastT = smp.input[smp.input.length - 1];
      if (lastT > maxTime) maxTime = lastT;
      if (ch.path === 'weights') {
        warnings.push(`Ignoring morph-target 'weights' channel in clip '${spec.name}'.`);
        continue;
      }
      let entry = channelMap.get(ch.targetNode);
      if (!entry) {
        entry = {};
        channelMap.set(ch.targetNode, entry);
      }
      entry[ch.path] = smp;
    }

    const durationSec = maxTime;
    let frameCount;
    if (durationSec <= 1e-9) {
      frameCount = 1;
    } else if (spec.loop) {
      frameCount = Math.max(1, Math.round(durationSec * clipFps));
    } else {
      frameCount = Math.max(1, Math.round(durationSec * clipFps)) + 1;
    }

    const clipFrames = [];
    for (let k = 0; k < frameCount; k++) {
      let sampleTime;
      if (durationSec <= 1e-9) {
        sampleTime = 0;
      } else if (spec.loop) {
        sampleTime = k / clipFps;
      } else {
        sampleTime = Math.min(durationSec, k / clipFps);
      }
      clipFrames.push(evaluatePoseAtTime(channelMap, sampleTime));
    }

    // Measure raw root displacement over [0, durationSec]
    const poseStart = clipFrames[0];
    const poseEnd = spec.loop ? evaluatePoseAtTime(channelMap, durationSec) : clipFrames[frameCount - 1];
    const rootDisp = [
      poseEnd.rawRootPos[0] - poseStart.rawRootPos[0],
      poseEnd.rawRootPos[1] - poseStart.rawRootPos[1],
      poseEnd.rawRootPos[2] - poseStart.rawRootPos[2],
    ];
    const strideMeters = Math.hypot(rootDisp[0], rootDisp[2]);
    const speedMps = durationSec > 1e-9 ? strideMeters / durationSec : 0;

    // Loop seam validation (<= 5 mm or --force-loop crossfade)
    let seamErrorMm = 0;
    if (spec.loop) {
      let maxDeltaM = 0;
      let worstVert = 0;
      for (let v = 0; v < V; v++) {
        const dx = poseEnd.bakedPos[v * 3] - poseStart.bakedPos[v * 3];
        const dy = poseEnd.bakedPos[v * 3 + 1] - poseStart.bakedPos[v * 3 + 1];
        const dz = poseEnd.bakedPos[v * 3 + 2] - poseStart.bakedPos[v * 3 + 2];
        const d = Math.hypot(dx, dy, dz);
        if (d > maxDeltaM) {
          maxDeltaM = d;
          worstVert = v;
        }
      }
      seamErrorMm = maxDeltaM * 1000;
      if (seamErrorMm > 5.0) {
        if (!forceLoop) {
          throw new Error(
            `Loop seam error on clip '${spec.name}' vertex ${worstVert} is ${seamErrorMm.toFixed(3)} mm (> 5.0 mm). Fix animation loop or pass --force-loop.`,
          );
        }
        // Crossfade last 10% of frames toward pose(0)
        const startBlendFrame = Math.floor(frameCount * 0.9);
        const span = Math.max(1, frameCount - startBlendFrame);
        for (let k = startBlendFrame; k < frameCount; k++) {
          const alpha = (k - startBlendFrame + 1) / span;
          const f = clipFrames[k];
          for (let v = 0; v < V; v++) {
            for (let c = 0; c < 3; c++) {
              f.bakedPos[v * 3 + c] =
                f.bakedPos[v * 3 + c] + alpha * (poseStart.bakedPos[v * 3 + c] - f.bakedPos[v * 3 + c]);
            }
            const nx = f.bakedNrm[v * 3] + alpha * (poseStart.bakedNrm[v * 3] - f.bakedNrm[v * 3]);
            const ny = f.bakedNrm[v * 3 + 1] + alpha * (poseStart.bakedNrm[v * 3 + 1] - f.bakedNrm[v * 3 + 1]);
            const nz = f.bakedNrm[v * 3 + 2] + alpha * (poseStart.bakedNrm[v * 3 + 2] - f.bakedNrm[v * 3 + 2]);
            const len = Math.hypot(nx, ny, nz) || 1;
            f.bakedNrm[v * 3] = nx / len;
            f.bakedNrm[v * 3 + 1] = ny / len;
            f.bakedNrm[v * 3 + 2] = nz / len;
          }
        }
        warnings.push(
          `Applied --force-loop 10% tail crossfade on clip '${spec.name}' (original seam ${seamErrorMm.toFixed(2)} mm).`,
        );
        seamErrorMm = 0;
      }
    }

    const firstFrame = totalFrames;
    for (let k = 0; k < frameCount; k++) {
      const f = clipFrames[k];
      const deltaArr = new Float64Array(V * 3);
      for (let v = 0; v < V; v++) {
        const px = f.bakedPos[v * 3];
        const py = f.bakedPos[v * 3 + 1];
        const pz = f.bakedPos[v * 3 + 2];
        const r = Math.hypot(px, py, pz);
        if (r > cullRadius) cullRadius = r;

        deltaArr[v * 3] = px - dequantisedBindPos[v * 3];
        deltaArr[v * 3 + 1] = py - dequantisedBindPos[v * 3 + 1];
        deltaArr[v * 3 + 2] = pz - dequantisedBindPos[v * 3 + 2];
      }
      allPosDeltas.push(deltaArr);
      allNormals.push(f.bakedNrm);
      totalFrames++;
    }

    const clipEvents = (eventsByClip.get(spec.name) ?? []).map((ev) => ({
      name: ev.name,
      phase: Number(ev.phase.toFixed(6)),
    }));

    clipMeta.push({
      id: clipId,
      name: spec.name,
      fps: clipFps,
      firstFrame,
      frameCount,
      durationSec: Number(durationSec.toFixed(6)),
      loop: spec.loop,
      hold: spec.hold,
      rootMotion: rootMotionMode,
      strideMeters: Number(strideMeters.toFixed(6)),
      speedMps: Number(speedMps.toFixed(6)),
      rootDisplacement: [
        Number(rootDisp[0].toFixed(6)),
        Number(rootDisp[1].toFixed(6)),
        Number(rootDisp[2].toFixed(6)),
      ],
      events: clipEvents,
      seamErrorMm: Number(seamErrorMm.toFixed(4)),
    });
  }

  return {
    vertexCount: V,
    totalFrames,
    cullRadius: Math.fround(cullRadius),
    clipMeta,
    allPosDeltas,
    allNormals,
    warnings,
  };
}
