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

  /* 로그인 배경: 절제된 건물 매스 모델 + 얇은 그리드 */
  async function mountAuth(host) {
    if (!host) return null
    const THREE = await loadThree()
    if (!THREE || !host.isConnected) return null
    let renderer
    try { renderer = makeRenderer(THREE, host) } catch (e) { return null }

    const scene = new THREE.Scene()
    const camera = new THREE.OrthographicCamera(-10, 10, 6, -6, 0.1, 100)
    camera.userData.frustum = 11
    camera.position.set(12, 10, 14)
    camera.lookAt(0, 2, 0)

    const root = new THREE.Group()
    scene.add(root)

    const slabMat = new THREE.MeshStandardMaterial({ color: 0xf3f1ea, roughness: 0.9, metalness: 0 })
    const wallMat = new THREE.MeshStandardMaterial({ color: 0xdbe3d7, roughness: 0.85, metalness: 0 })
    const glassMat = new THREE.MeshStandardMaterial({ color: 0x87a282, roughness: 0.5, metalness: 0.05, transparent: true, opacity: 0.72 })
    const edgeMat = new THREE.LineBasicMaterial({ color: 0x2d5427, transparent: true, opacity: 0.34 })

    const floors = 4
    const cols = 4
    const bw = 7.2, bd = 3.4, fh = 1.45
    for (let f = 0; f < floors; f++) {
      const y = f * fh
      const slab = new THREE.Mesh(new THREE.BoxGeometry(bw, 0.12, bd), slabMat)
      slab.position.set(0, y, 0)
      root.add(slab)
      root.add(new THREE.LineSegments(new THREE.EdgesGeometry(slab.geometry), edgeMat).translateX(0).translateY(y))

      for (let c = 0; c < cols; c++) {
        const x = -bw / 2 + (c + 0.5) * (bw / cols)
        const w = bw / cols - 0.22
        // 전면 유리/벽체
        const front = new THREE.Mesh(new THREE.BoxGeometry(w, fh - 0.24, 0.08), f === 0 && c === 1 ? wallMat : glassMat)
        front.position.set(x, y + fh / 2, bd / 2 - 0.06)
        root.add(front)
        root.add(new THREE.LineSegments(new THREE.EdgesGeometry(front.geometry), edgeMat).translateX(x).translateY(y + fh / 2).translateZ(bd / 2 - 0.06))
        // 측면 벽체
        const side = new THREE.Mesh(new THREE.BoxGeometry(0.08, fh - 0.24, bd - 0.25), wallMat)
        side.position.set(-bw / 2 + 0.05, y + fh / 2, 0)
        root.add(side)
      }
    }
    const roof = new THREE.Mesh(new THREE.BoxGeometry(bw + 0.16, 0.16, bd + 0.16), slabMat)
    roof.position.set(0, floors * fh, 0)
    root.add(roof)
    root.add(new THREE.LineSegments(new THREE.EdgesGeometry(roof.geometry), edgeMat).translateY(floors * fh))

    // 바닥 그리드
    const grid = new THREE.GridHelper(20, 20, 0x9fb09b, 0xdbe2d8)
    grid.material.transparent = true
    grid.material.opacity = 0.35
    grid.position.y = -0.08
    root.add(grid)

    scene.add(new THREE.HemisphereLight(0xffffff, 0xdfe8db, 1.15))
    const dir = new THREE.DirectionalLight(0xffffff, 0.55)
    dir.position.set(8, 14, 10)
    scene.add(dir)

    root.position.set(3.2, -2.6, 0)
    root.scale.setScalar(0.95)
    resizeToHost(renderer, camera, host)

    let targetY = 0, curY = 0
    const onMove = (e) => {
      targetY = (e.clientX / Math.max(window.innerWidth, 1) - 0.5) * 0.28
    }
    window.addEventListener('pointermove', onMove, { passive: true })
    const onResize = () => resizeToHost(renderer, camera, host)
    window.addEventListener('resize', onResize)

    const stop = frameLoop(renderer, scene, camera, (t) => {
      curY += (targetY - curY) * 0.04
      root.rotation.y = -0.62 + curY + Math.sin(t * 0.00025) * 0.05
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
