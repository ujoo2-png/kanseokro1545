/*
 * scene3d.js — Three.js 기반 건물 아이소메트릭 뷰
 * 로그인 배경(건물 매스 모델) / 대시보드 층별 현황(세대 상태 3D)
 * WebGL 또는 CDN 로드 실패 시 조용히 2D 화면으로 폴백한다.
 */

const Scene3D = (function () {
  let threePromise = null

  function loadThree() {
    if (window.THREE) return Promise.resolve(window.THREE)
    if (threePromise) return threePromise
    threePromise = new Promise((resolve) => {
      const s = document.createElement('script')
      s.src = 'https://unpkg.com/three@0.128.0/build/three.min.js'
      s.async = true
      s.onload = () => resolve(window.THREE || null)
      s.onerror = () => {
        const fallback = document.createElement('script')
        fallback.src = 'https://cdn.jsdelivr.net/npm/three@0.128.0/build/three.min.js'
        fallback.async = true
        fallback.onload = () => resolve(window.THREE || null)
        fallback.onerror = () => resolve(null)
        document.head.appendChild(fallback)
      }
      document.head.appendChild(s)
    })
    return threePromise
  }

  const STATUS = {
    active:      { color: 0x6e8f69, edge: 0x2d5427 },
    vacant:      { color: 0xdfb0a9, edge: 0xc0352b },
    expiring:    { color: 0xe8c877, edge: 0xb07a00 },
    maintenance: { color: 0xe2a77b, edge: 0xc15d15 },
  }

  function makeRenderer(THREE, host) {
    const renderer = new THREE.WebGLRenderer({ alpha: true, antialias: true, powerPreference: 'low-power' })
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.75))
    renderer.setClearColor(0x000000, 0)
    renderer.domElement.style.cssText = 'display:block;width:100%;height:100%;'
    host.innerHTML = ''
    host.appendChild(renderer.domElement)
    return renderer
  }

  function resizeToHost(renderer, camera, host) {
    const w = Math.max(host.clientWidth, 1)
    const h = Math.max(host.clientHeight, 1)
    renderer.setSize(w, h, false)
    const aspect = w / h
    const frustum = camera.userData.frustum || 10
    camera.left = -frustum * aspect / 2
    camera.right = frustum * aspect / 2
    camera.top = frustum / 2
    camera.bottom = -frustum / 2
    camera.updateProjectionMatrix()
  }

  function frameLoop(renderer, scene, camera, tick) {
    let raf = 0
    let running = true
    const reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches
    const loop = (t) => {
      if (!running) return
      raf = requestAnimationFrame(loop)
      if (document.hidden) return
      if (!reduced && tick) tick(t)
      renderer.render(scene, camera)
    }
    raf = requestAnimationFrame(loop)
    return () => { running = false; cancelAnimationFrame(raf) }
  }

  /* 로그인 히어로: 원근 카메라 + 대형 건물 매스 (의도가 즉시 보이도록) */
  async function mountAuth(host) {
    if (!host || host.clientWidth <= 0) return null
    const THREE = await loadThree()
    if (!THREE || !host.isConnected || host.clientWidth <= 0) return null
    let renderer
    try { renderer = makeRenderer(THREE, host) } catch (e) { return null }

    const scene = new THREE.Scene()
    scene.fog = new THREE.Fog(0x1c3819, 14, 28)

    const camera = new THREE.PerspectiveCamera(42, 1, 0.1, 80)
    camera.position.set(10.5, 7.2, 12.5)
    camera.lookAt(0, 2.6, 0)

    const root = new THREE.Group()
    scene.add(root)

    const matSlab = new THREE.MeshStandardMaterial({ color: 0xf2f5ee, roughness: 0.72, metalness: 0.04 })
    const matCore = new THREE.MeshStandardMaterial({ color: 0x2f5a2b, roughness: 0.78, metalness: 0.03 })
    const matCoreDark = new THREE.MeshStandardMaterial({ color: 0x244722, roughness: 0.85 })
    const matGlass = new THREE.MeshStandardMaterial({ color: 0xaecaab, roughness: 0.25, metalness: 0.1, transparent: true, opacity: 0.92 })
    const matGlassDark = new THREE.MeshStandardMaterial({ color: 0x7ea07a, roughness: 0.3, metalness: 0.08, transparent: true, opacity: 0.9 })
    const matLit = new THREE.MeshStandardMaterial({ color: 0xffefbf, emissive: 0xf2c85a, emissiveIntensity: 0.95, roughness: 0.35 })
    const matAccent = new THREE.MeshStandardMaterial({ color: 0x9dc093, roughness: 0.5, metalness: 0.05 })
    const edgeMat = new THREE.LineBasicMaterial({ color: 0xf7faf4, transparent: true, opacity: 0.28 })

    const floors = 4
    const cols = 3
    const bw = 7.2
    const bd = 4.0
    const fh = 1.45
    const totalH = floors * fh

    // 기단/지면
    const podium = new THREE.Mesh(new THREE.BoxGeometry(bw + 1.8, 0.38, bd + 1.8), matCoreDark)
    podium.position.set(0, -0.19, 0)
    podium.receiveShadow = false
    root.add(podium)

    const ground = new THREE.Mesh(new THREE.PlaneGeometry(40, 40), new THREE.MeshBasicMaterial({ color: 0x294d25, transparent: true, opacity: 0.35 }))
    ground.rotation.x = -Math.PI / 2
    ground.position.y = -0.39
    root.add(ground)

    // 후면 코어(건물 볼륨을 확실히)
    const back = new THREE.Mesh(new THREE.BoxGeometry(bw - 0.2, totalH + 0.2, 0.22), matCore)
    back.position.set(0, totalH / 2 - 0.1, -bd / 2 + 0.18)
    root.add(back)

    const litWindows = []
    for (let f = 0; f < floors; f++) {
      const y = f * fh

      // 바닥 슬래브
      const slab = new THREE.Mesh(new THREE.BoxGeometry(bw, 0.16, bd), matSlab)
      slab.position.set(0, y, 0)
      root.add(slab)
      const slabEdge = new THREE.LineSegments(new THREE.EdgesGeometry(slab.geometry), edgeMat)
      slabEdge.position.copy(slab.position)
      root.add(slabEdge)

      // 측면 프레임
      const sideL = new THREE.Mesh(new THREE.BoxGeometry(0.18, fh - 0.08, bd), matCore)
      sideL.position.set(-bw / 2 + 0.09, y + fh / 2, 0)
      root.add(sideL)
      const sideR = sideL.clone()
      sideR.position.x = bw / 2 - 0.09
      root.add(sideR)

      // 앞면 창호/발코니 라인
      const beam = new THREE.Mesh(new THREE.BoxGeometry(bw - 0.3, 0.1, 0.18), matAccent)
      beam.position.set(0, y + fh - 0.12, bd / 2 - 0.05)
      root.add(beam)

      for (let c = 0; c < cols; c++) {
        const x = -bw / 2 + (c + 0.5) * (bw / cols)
        const w = bw / cols - 0.34
        const h = fh - 0.42
        const isLit = (f === 0 && c === 0) || (f === 1 && c === 2) || (f === 2 && c === 1) || (f === 3 && c === 0)
        const mat = isLit ? matLit : ((f + c) % 2 === 0 ? matGlass : matGlassDark)
        const win = new THREE.Mesh(new THREE.BoxGeometry(w, h, 0.12), mat)
        win.position.set(x, y + fh / 2 - 0.02, bd / 2 - 0.02)
        root.add(win)

        // 창틀
        const frame = new THREE.LineSegments(new THREE.EdgesGeometry(win.geometry), new THREE.LineBasicMaterial({ color: 0xeaf2e6, transparent: true, opacity: 0.45 }))
        frame.position.copy(win.position)
        root.add(frame)

        // 세로 mullion
        const mull = new THREE.Mesh(new THREE.BoxGeometry(0.04, h, 0.14), matSlab)
        mull.position.set(x, y + fh / 2 - 0.02, bd / 2 + 0.01)
        root.add(mull)

        if (isLit) litWindows.push({ mesh: win, base: 0.75 + (c * 0.07), phase: f * 0.9 + c * 0.4 })
      }

      // 층 바닥 표시 핀(측면)
      const fin = new THREE.Mesh(new THREE.BoxGeometry(0.22, 0.06, 0.7), matSlab)
      fin.position.set(bw / 2 + 0.08, y + 0.22, bd / 2 - 0.55)
      root.add(fin)
    }

    // 옥상
    const roof = new THREE.Mesh(new THREE.BoxGeometry(bw + 0.5, 0.22, bd + 0.5), matSlab)
    roof.position.set(0, totalH, 0)
    root.add(roof)
    const roofEdge = new THREE.LineSegments(new THREE.EdgesGeometry(roof.geometry), edgeMat)
    roofEdge.position.copy(roof.position)
    root.add(roofEdge)

    // 옥상 옥탑/사인 (건물 정체성 명확화)
    const pent = new THREE.Mesh(new THREE.BoxGeometry(2.4, 0.7, 1.4), matCore)
    pent.position.set(-1.6, totalH + 0.48, -0.6)
    root.add(pent)
    const signMat = (() => {
      try {
        const c = document.createElement('canvas'); c.width = 256; c.height = 96
        const ctx = c.getContext('2d')
        ctx.fillStyle = '#f6f9f3'; ctx.fillRect(0, 0, 256, 96)
        ctx.fillStyle = '#2d5427'; ctx.font = 'bold 52px Arial, sans-serif'
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText('1545', 128, 52)
        const tex = new THREE.CanvasTexture(c)
        return new THREE.MeshStandardMaterial({ map: tex, emissive: 0xd8ead2, emissiveIntensity: 0.25, roughness: 0.5 })
      } catch (e) {
        return new THREE.MeshStandardMaterial({ color: 0xf4f8f1, emissive: 0xd8ead2, emissiveIntensity: 0.35, roughness: 0.5 })
      }
    })()
    const sign = new THREE.Mesh(new THREE.BoxGeometry(1.8, 0.42, 0.08), signMat)
    sign.position.set(-1.6, totalH + 0.5, 0.14)
    root.add(sign)

    // 1층 출입구
    const entrance = new THREE.Mesh(new THREE.BoxGeometry(1.8, 1.1, 0.24), new THREE.MeshStandardMaterial({ color: 0xe8efe3, roughness: 0.45, metalness: 0.05 }))
    entrance.position.set(1.8, 0.55, bd / 2 + 0.06)
    root.add(entrance)
    const canopy = new THREE.Mesh(new THREE.BoxGeometry(2.2, 0.1, 0.9), matSlab)
    canopy.position.set(1.8, 1.16, bd / 2 + 0.36)
    root.add(canopy)

    // 주변 볼륨(도시 맥락, 작게)
    const blockA = new THREE.Mesh(new THREE.BoxGeometry(2.2, 2.2, 2.2), new THREE.MeshStandardMaterial({ color: 0x3a6135, roughness: 0.9, transparent: true, opacity: 0.45 }))
    blockA.position.set(-6.2, 0.72, -2.5)
    root.add(blockA)
    const blockB = new THREE.Mesh(new THREE.BoxGeometry(1.8, 3.4, 1.8), new THREE.MeshStandardMaterial({ color: 0x446d3f, roughness: 0.9, transparent: true, opacity: 0.35 }))
    blockB.position.set(6.6, 1.32, -1.8)
    root.add(blockB)

    // 조명
    scene.add(new THREE.AmbientLight(0xffffff, 0.62))
    scene.add(new THREE.HemisphereLight(0xf6fbf2, 0x294d25, 0.72))
    const key = new THREE.DirectionalLight(0xfff6dd, 1.05)
    key.position.set(8, 12, 10)
    scene.add(key)
    const fill = new THREE.DirectionalLight(0xbfd8b8, 0.55)
    fill.position.set(-10, 7, 8)
    scene.add(fill)
    const rim = new THREE.PointLight(0xf6d98a, 0.7, 40)
    rim.position.set(-4, 5, 6)
    scene.add(rim)

    root.position.set(0.4, -2.3, 0)
    root.rotation.y = -0.58

    function resize() {
      const w = Math.max(host.clientWidth, 1)
      const h = Math.max(host.clientHeight, 1)
      renderer.setSize(w, h, false)
      camera.aspect = w / h
      camera.updateProjectionMatrix()
    }
    resize()

    let target = 0, current = 0
    const onMove = (e) => { target = (e.clientX / Math.max(window.innerWidth, 1) - 0.5) * 0.55 }
    window.addEventListener('pointermove', onMove, { passive: true })
    const onResize = () => resize()
    window.addEventListener('resize', onResize)

    const stop = frameLoop(renderer, scene, camera, (t) => {
      current += (target - current) * 0.035
      const auto = Math.sin(t * 0.00035) * 0.18
      root.rotation.y = -0.58 + current + auto
      root.position.y = -2.3 + Math.sin(t * 0.0005) * 0.04
      // 점등 창 은은한 펄스
      for (let i = 0; i < litWindows.length; i++) {
        const w = litWindows[i]
        w.mesh.material.emissiveIntensity = w.base + Math.sin(t * 0.0012 + w.phase) * 0.18
      }
    })

    return {
      dispose() {
        stop()
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('resize', onResize)
        scene.traverse((o) => {
          if (o.geometry) o.geometry.dispose()
          if (o.material) {
            if (Array.isArray(o.material)) o.material.forEach(m => m.dispose())
            else o.material.dispose()
          }
        })
        renderer.dispose()
        if (renderer.domElement.parentNode === host) host.removeChild(renderer.domElement)
      },
    }
  }

  /* 대시보드 층별 현황: 실제 세대 상태를 아이소메트릭 매스로 표시 */
  async function mountFloorPlan(host, units) {
    if (!host) return null
    const THREE = await loadThree()
    if (!THREE || !host.isConnected || !units || !units.length) return null
    let renderer
    try { renderer = makeRenderer(THREE, host) } catch (e) { return null }

    const scene = new THREE.Scene()
    const camera = new THREE.OrthographicCamera(-10, 10, 6, -6, 0.1, 100)
    camera.userData.frustum = 9
    camera.position.set(12, 10, 14)
    camera.lookAt(0, 1.5, 0)

    const root = new THREE.Group()
    scene.add(root)
    const edgeMat = new THREE.LineBasicMaterial({ color: 0x2d5427, transparent: true, opacity: 0.22 })
    const pickables = []

    const floors = {}
    units.forEach(u => {
      const floorNum = parseInt(String(u.name || '').charAt(0), 10)
      if (isNaN(floorNum)) return
      if (!floors[floorNum]) floors[floorNum] = []
      floors[floorNum].push(u)
    })
    const floorKeys = Object.keys(floors).sort((a, b) => Number(a) - Number(b))
    const maxCols = Math.max(1, ...floorKeys.map(k => floors[k].length))
    const cw = 1.05, ch = 0.82, gap = 0.14
    const totalW = maxCols * cw + (maxCols - 1) * gap

    floorKeys.forEach((fk, fi) => {
      const list = floors[fk].sort((a, b) => String(a.name).localeCompare(String(b.name)))
      const y = fi * (ch + 0.22)
      const slab = new THREE.Mesh(
        new THREE.BoxGeometry(totalW + 0.4, 0.08, 1.35),
        new THREE.MeshStandardMaterial({ color: 0xf6f5f0, roughness: 0.95 })
      )
      slab.position.set(0, y, 0)
      root.add(slab)

      list.forEach((u, ci) => {
        const st = STATUS[u.status] || STATUS.active
        const geo = new THREE.BoxGeometry(cw, ch, 1.05)
        const mat = new THREE.MeshStandardMaterial({ color: st.color, roughness: 0.78 })
        const box = new THREE.Mesh(geo, mat)
        const x = -totalW / 2 + cw / 2 + ci * (cw + gap)
        box.position.set(x, y + ch / 2 + 0.06, 0)
        box.userData = { name: u.name, status: u.status, tooltip: u.tooltip }
        root.add(box)
        root.add(new THREE.LineSegments(new THREE.EdgesGeometry(geo), edgeMat).translateX(x).translateY(y + ch / 2 + 0.06))
        pickables.push(box)
      })
    })

    const totalH = floorKeys.length * (ch + 0.22)
    root.position.set(0, -totalH / 2 + 0.6, 0)
    scene.add(new THREE.HemisphereLight(0xffffff, 0xdde5da, 1.25))
    const dir = new THREE.DirectionalLight(0xffffff, 0.5)
    dir.position.set(8, 14, 10)
    scene.add(dir)
    resizeToHost(renderer, camera, host)

    const raycaster = new THREE.Raycaster()
    const mouse = new THREE.Vector2()
    let hovered = null
    const tooltip = document.createElement('div')
    tooltip.style.cssText = 'position:absolute;pointer-events:none;display:none;background:#1f2a1d;color:#fff;padding:6px 10px;border-radius:8px;font-size:11px;line-height:1.5;white-space:pre-line;z-index:5;box-shadow:0 6px 16px rgba(0,0,0,.18);max-width:220px'
    host.style.position = 'relative'
    host.appendChild(tooltip)

    const pick = (e) => {
      const rect = renderer.domElement.getBoundingClientRect()
      mouse.x = ((e.clientX - rect.left) / rect.width) * 2 - 1
      mouse.y = -((e.clientY - rect.top) / rect.height) * 2 + 1
      raycaster.setFromCamera(mouse, camera)
      const hit = raycaster.intersectObjects(pickables, false)[0]
      return hit ? hit.object : null
    }
    const onMove = (e) => {
      const obj = pick(e)
      if (obj !== hovered) {
        if (hovered) hovered.material.emissive.setHex(0x000000)
        hovered = obj
        if (hovered) hovered.material.emissive.setHex(0x1a2b18)
      }
      if (hovered) {
        tooltip.textContent = hovered.userData.name + (hovered.userData.tooltip ? '\n' + hovered.userData.tooltip : '')
        tooltip.style.display = 'block'
        const rect = host.getBoundingClientRect()
        tooltip.style.left = Math.min(e.clientX - rect.left + 12, rect.width - 230) + 'px'
        tooltip.style.top = Math.max(e.clientY - rect.top - 12, 8) + 'px'
      } else {
        tooltip.style.display = 'none'
      }
      renderer.domElement.style.cursor = hovered ? 'pointer' : 'default'
    }
    const onLeave = () => {
      if (hovered) hovered.material.emissive.setHex(0x000000)
      hovered = null
      tooltip.style.display = 'none'
    }
    const onClick = (e) => {
      const obj = pick(e)
      if (obj && typeof goToUnit === 'function') goToUnit(obj.userData.name)
    }
    renderer.domElement.addEventListener('pointermove', onMove)
    renderer.domElement.addEventListener('pointerleave', onLeave)
    renderer.domElement.addEventListener('click', onClick)
    const onResize = () => resizeToHost(renderer, camera, host)
    window.addEventListener('resize', onResize)

    const stop = frameLoop(renderer, scene, camera, null)

    return {
      dispose() {
        stop()
        renderer.domElement.removeEventListener('pointermove', onMove)
        renderer.domElement.removeEventListener('pointerleave', onLeave)
        renderer.domElement.removeEventListener('click', onClick)
        window.removeEventListener('resize', onResize)
        tooltip.remove()
        scene.traverse((o) => {
          if (o.geometry) o.geometry.dispose()
          if (o.material) {
            if (Array.isArray(o.material)) o.material.forEach(m => m.dispose())
            else o.material.dispose()
          }
        })
        renderer.dispose()
        if (renderer.domElement.parentNode === host) host.removeChild(renderer.domElement)
      },
    }
  }

  return { loadThree, mountAuth, mountFloorPlan }
})()
