import { useState, useEffect, useRef } from "react"
import { Link, useNavigate, useParams } from "react-router-dom"
import { MapPin, ArrowLeft, Save, X, Shapes, Search, Plus, Ruler } from "lucide-react"
import { adminAPI } from "@food/api"
import { Dialog, DialogContent, DialogFooter, DialogTitle } from "@food/components/ui/dialog"
import { toast } from "sonner"
import { getGoogleMapsApiKey } from "@food/utils/googleMapsApiKey"
import { Loader } from "@googlemaps/js-api-loader"
import { PlaceDetails, PlaceSuggestions } from "@food/utils/placesNew"
import { ZONE_PALETTE, normalizeHex, zoneColor } from "@food/utils/zoneColors"
import { zoneMeasureText } from "@food/utils/zoneMeasure"
import { pointWellInsideZone, segmentCrossesZone, shapeCrossesItself, zonesOverlap } from "@food/utils/zoneGeometry"
const debugLog = (...args) => {}
const debugWarn = (...args) => {}
const debugError = (...args) => {}


export default function AddZone() {
  const navigate = useNavigate()
  const { id } = useParams()
  const isEditMode = !!id && !window.location.pathname.includes('/view/')
  // Zones are flat (no zones inside zones), so a new zone never has a parent.
  const presetParent = ""
  // Coming from a city's page ("Add zone in <city>"): that city is chosen.
  const presetCityId = (() => {
    try {
      const v = new URLSearchParams(window.location.search).get("cityId") || ""
      return /^[0-9a-f]{24}$/i.test(v) ? v : ""
    } catch {
      return ""
    }
  })()
  // Cities come from the Cities screen; a zone only picks one of them.
  const [cityOptions, setCityOptions] = useState([])
  const [cityLoadError, setCityLoadError] = useState("")
  const mapRef = useRef(null)
  const mapInstanceRef = useRef(null)
  const polygonRef = useRef(null)
  const pathMarkersRef = useRef([])
  const draftPolylineRef = useRef(null)
  const mapClickListenerRef = useRef(null)
  const polygonListenersRef = useRef([])
  const isDrawingRef = useRef(false)
  const coordinatesRef = useRef([])
  const savedBoundaryRef = useRef([])
  const savedNameRef = useRef("")
  
  const [googleMapsApiKey, setGoogleMapsApiKey] = useState("")
  const [mapLoading, setMapLoading] = useState(true)
  const [loading, setLoading] = useState(false)
  const [saveMessage, setSaveMessage] = useState("")
  const [recentlySavedZones, setRecentlySavedZones] = useState([])
  const [boundaryChange, setBoundaryChange] = useState(null)
  // A zone saved earlier on this Add Zone page whose points were dragged:
  // { zone, coords }. Same confirm dialog as editing a saved zone.
  const [savedZoneChange, setSavedZoneChange] = useState(null)
  // Moving points only notes the change; "save changes?" is asked once, when
  // Save Zone (or Save changes) is clicked.
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [boundaryError, setBoundaryError] = useState("")
  
  useEffect(() => {
    let alive = true
    adminAPI
      .getCities({ limit: 500 })
      .then((res) => {
        if (!alive) return
        const list = res?.data?.data?.cities || []
        setCityOptions(list)
        // The city from the link: fill in its name too.
        const preset = list.find((c) => String(c.id || c._id) === presetCityId)
        if (preset) setFormData((prev) => (prev.cityId === presetCityId ? { ...prev, city: preset.name } : prev))
      })
      .catch(() => alive && setCityLoadError("Could not load cities"))
    return () => {
      alive = false
    }
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  // Form state
  const [formData, setFormData] = useState({
    country: "India",
    zoneName: "",
    unit: "kilometer",
    city: "",
    cityId: presetCityId,
    // "" means follow the platform switch, which is not the same as off.
    codEnabled: "",
    codMinDeliveredOrders: "0",
    // "main": customers order here (also any plain zone). "small": drawn
    // inside a main zone; only decides which riders get its orders.
    zoneType: presetParent ? "small" : "main",
    parentZoneId: presetParent,
    // "#RRGGBB". Blank on a new zone until the admin picks one: the next
    // palette colour is shown and saved.
    color: "",
  })
  // What the HEX box shows while the admin types (may be half a code).
  const [hexDraft, setHexDraft] = useState("")
  // Edit mode: the zone's updatedAt when this form loaded it. Sent with the
  // save, so a change someone else saved meanwhile is not silently overwritten.
  const [loadedVersion, setLoadedVersion] = useState("")
  // Edit mode: how many small zones this zone already has (then it cannot
  // become a small zone itself).
  const [ownSmallZoneCount, setOwnSmallZoneCount] = useState(0)

  const [coordinates, setCoordinates] = useState([])
  const [isDrawing, setIsDrawing] = useState(false)
  const [locationSearch, setLocationSearch] = useState("")
  const [searchSuggestions, setSearchSuggestions] = useState([])
  const [showSuggestions, setShowSuggestions] = useState(false)
  const [existingZones, setExistingZones] = useState([])
  // New zone only: zones already drawn in this session, waiting for
  // "Save All Zones". The one being drawn now is not in here.
  const [drafts, setDrafts] = useState([])
  // Server problems per draft, by draft key; "current" is the zone on the form.
  const [draftErrors, setDraftErrors] = useState({})
  const draftPolygonsRef = useRef([])
  const draftKeyRef = useRef(0)
  // Why the last point was refused, or which zones the shape overlaps. Zones
  // of a city can't overlap; this says so while drawing instead of on save.
  const [overlapNotice, setOverlapNotice] = useState("")
  // Map listeners outlive renders, so they read these from refs.
  const overlapSourceRef = useRef({ zones: [], drafts: [], cityId: "", city: "" })
  // The colour this zone is drawn and saved in.
  const drawColor =
    normalizeHex(formData.color) ||
    ZONE_PALETTE[(existingZones.length + drafts.length) % ZONE_PALETTE.length].hex
  // Map listeners outlive renders, so they read the colour from here.
  const drawColorRef = useRef(drawColor)
  drawColorRef.current = drawColor
  overlapSourceRef.current = { zones: existingZones, drafts, cityId: formData.cityId, city: formData.city }
  const autocompleteInputRef = useRef(null)
  const autocompleteServiceRef = useRef(null)
  const placesServiceRef = useRef(null)
  const suggestionsDebounceRef = useRef(null)
  const existingZonesPolygonsRef = useRef([])

  useEffect(() => {
    coordinatesRef.current = coordinates
  }, [coordinates])

  useEffect(() => {
    isDrawingRef.current = isDrawing
  }, [isDrawing])

  useEffect(() => {
    return () => {
      if (suggestionsDebounceRef.current) {
        clearTimeout(suggestionsDebounceRef.current)
        suggestionsDebounceRef.current = null
      }
    }
  }, [])

  useEffect(() => {
    fetchExistingZones()
    loadGoogleMaps()
    if (isEditMode && id) {
      fetchZone()
    }
  }, [id, isEditMode])

  // Center map on India when country is selected
  useEffect(() => {
    if (formData.country === "India" && mapInstanceRef.current) {
      const indiaCenter = { lat: 20.5937, lng: 78.9629 }
      mapInstanceRef.current.setCenter(indiaCenter)
      mapInstanceRef.current.setZoom(5)
    }
  }, [formData.country])

  // Initialize Places Autocomplete when map is loaded
  useEffect(() => {
    if (!mapLoading && mapInstanceRef.current && autocompleteInputRef.current && window.google?.maps?.places) {
      if (!autocompleteServiceRef.current && window.google.maps.places.AutocompleteService) {
        autocompleteServiceRef.current = new PlaceSuggestions()
      }
      if (!placesServiceRef.current && window.google.maps.places.PlacesService) {
        placesServiceRef.current = new PlaceDetails(mapInstanceRef.current)
      }
    }
  }, [mapLoading])

  // Draw the saved boundary when both the map and the zone have loaded.
  useEffect(() => {
    if (isEditMode && coordinates.length >= 3 && !mapLoading && !isDrawingRef.current &&
        !polygonRef.current && mapInstanceRef.current && window.google) {
      drawExistingPolygon(window.google, mapInstanceRef.current, coordinates)
    }
  }, [isEditMode, coordinates.length, mapLoading])


  const fetchExistingZones = async () => {
    try {
      const response = await adminAPI.getZones({ limit: 1000 })
      if (response.data?.success && response.data.data?.zones) {
        // Filter out the current zone if in edit mode
        const zones = isEditMode && id 
          ? response.data.data.zones.filter(zone => zone._id !== id)
          : response.data.data.zones
        setExistingZones(zones)
      }
    } catch (error) {
      debugError("Error fetching existing zones:", error)
      setExistingZones([])
    }
  }

  const fetchZone = async () => {
    try {
      setLoading(true)
      const response = await adminAPI.getZoneById(id)
      if (response.data?.success && response.data.data?.zone) {
        const zoneData = response.data.data.zone
        savedBoundaryRef.current = zoneData.coordinates || []
        savedNameRef.current = zoneData.name || zoneData.zoneName || ""
        setFormData({
          country: zoneData.country || "India",
          zoneName: zoneData.name || zoneData.zoneName || "",
          city: zoneData.cityRef?.name || zoneData.city || "",
          cityId: zoneData.cityId || "",
          // null is a real stored value here, so it must not collapse to "off".
          codEnabled:
            zoneData.codEnabled === true
              ? "on"
              : zoneData.codEnabled === false
                ? "off"
                : "",
          codMinDeliveredOrders: String(zoneData.codMinDeliveredOrders ?? 0),
          unit: zoneData.unit || "kilometer",
          zoneType: "main",
          parentZoneId: "",
          color: normalizeHex(zoneData.color) || "",
        })
        setHexDraft(normalizeHex(zoneData.color) || "")
        setLoadedVersion(zoneData.updatedAt || "")
        setOwnSmallZoneCount(Number(zoneData.smallZoneCount) || 0)

        if (zoneData.coordinates && zoneData.coordinates.length > 0) {
          setCoordinates(zoneData.coordinates)
        }
      }
    } catch (error) {
      debugError("Error fetching zone:", error)
      alert("Failed to load zone")
      navigate("/admin/food/zone-setup")
    } finally {
      setLoading(false)
    }
  }

  const loadGoogleMaps = async () => {
    try {
      const apiKey = await getGoogleMapsApiKey()
      setGoogleMapsApiKey(apiKey || "loaded")
      
      // Wait for Google Maps only if another page already started loading it.
      // With no script on the page, nothing is coming: waiting the full 5
      // seconds first is why the map took so long to appear.
      const mapsScriptPending = Array.from(document.getElementsByTagName("script"))
        .some((s) => s.src?.includes("maps.googleapis.com/maps/api/js"))
      let retries = 0
      const maxRetries = mapsScriptPending ? 50 : 0 // up to 5 seconds (50 * 100ms)

      while (!window.google && retries < maxRetries) {
        await new Promise(resolve => setTimeout(resolve, 100))
        retries++
      }

      // If Google Maps is already loaded, make sure Places is available too.
      if (window.google && window.google.maps) {
        if (!window.google.maps.places?.Autocomplete) {
          if (typeof window.google.maps.importLibrary === "function") {
            await window.google.maps.importLibrary("places")
          } else {
            const scripts = Array.from(document.getElementsByTagName("script"))
            const mapsScript = scripts.find((s) => s.src?.includes("maps.googleapis.com/maps/api/js"))
            if (mapsScript && !mapsScript.src.includes("libraries=places")) {
              mapsScript.remove()
              delete window.google
            }
          }
        }
      }

      if (window.google && window.google.maps) {
        initializeMap(window.google)
        return
      }

      // If Google Maps is not loaded yet and we have an API key, use Loader as fallback
      if (apiKey) {
        const loader = new Loader({
          apiKey: apiKey,
          version: "weekly",
          libraries: ["places", "geometry"]
        })

        const google = await loader.load()
        initializeMap(google)
      } else {
        setMapLoading(false)
      }
    } catch (error) {
      debugError("Error loading Google Maps:", error)
      setMapLoading(false)
    }
  }

  const initializeMap = (google) => {
    if (!mapRef.current) return

    // Initial location (India center)
    const initialLocation = { lat: 20.5937, lng: 78.9629 }

    // Create map
    const map = new google.maps.Map(mapRef.current, {
      center: initialLocation,
      zoom: 5,
      mapTypeControl: true,
      mapTypeControlOptions: {
        style: google.maps.MapTypeControlStyle.HORIZONTAL_BAR,
        position: google.maps.ControlPosition.TOP_RIGHT,
        mapTypeIds: [google.maps.MapTypeId.ROADMAP, google.maps.MapTypeId.SATELLITE]
      },
      zoomControl: true,
      streetViewControl: false,
      fullscreenControl: true,
      scrollwheel: true, // Enable mouse wheel zoom
      gestureHandling: 'greedy', // Allow zoom with mouse wheel and touch gestures
      disableDoubleClickZoom: false, // Allow double-click zoom
    })

    mapInstanceRef.current = map

    mapClickListenerRef.current?.remove?.()
    mapClickListenerRef.current = map.addListener('click', (event) => addPoint(event.latLng))

    setMapLoading(false)

    // Existing zones will be drawn by useEffect when data is ready

    // If in edit mode and coordinates are already loaded, draw the polygon
    if (isEditMode && coordinates.length >= 3) {
      setTimeout(() => {
        if (mapInstanceRef.current && window.google) {
          drawExistingPolygon(window.google, mapInstanceRef.current, coordinates)
        }
      }, 500) // Small delay to ensure map is fully loaded
    }
  }

  // Draw existing zones on the map
  const drawExistingZonesOnMap = (google, map) => {
    if (!existingZones || existingZones.length === 0) return

    // Clear previous existing zone polygons
    existingZonesPolygonsRef.current.forEach(polygon => {
      if (polygon) polygon.setMap(null)
    })
    existingZonesPolygonsRef.current = []

    existingZones.forEach((zone, index) => {
      if (!zone.coordinates || zone.coordinates.length < 3) return

      // Convert coordinates to LatLng array
      const path = zone.coordinates.map(coord => {
        const lat = typeof coord === 'object' ? (coord.latitude || coord.lat) : null
        const lng = typeof coord === 'object' ? (coord.longitude || coord.lng) : null
        if (lat === null || lng === null) return null
        return new google.maps.LatLng(lat, lng)
      }).filter(Boolean)

      if (path.length < 3) return

      // Every zone in its own colour. Drawing a small zone: its main zone gets
      // a thick outline with almost no fill (draw inside it) and
      // the other small zones of that main zone a strong outline (do not
      // overlap them). Everything else stays faint.
      const parentId = formData.zoneType === "small" ? formData.parentZoneId : ""
      const isParent = parentId && String(zone._id || zone.id) === parentId
      const isSibling = parentId && String(zone.parentZoneId || "") === parentId
      const color = zoneColor(zone, existingZones.indexOf(zone))
      // A zone saved a moment ago on this page: its points can be dragged
      // (not while a new zone is being drawn), and a change asks to be saved.
      const justSaved = !isEditMode && !isDrawing &&
        recentlySavedZones.some((z) => String(z.id || z._id) === String(zone.id || zone._id))
      const polygon = new google.maps.Polygon({
        paths: path,
        strokeColor: color,
        strokeOpacity: justSaved || isParent || isSibling ? 0.95 : 0.6,
        strokeWeight: isParent ? 4 : isSibling || justSaved ? 3 : 2,
        fillColor: color,
        fillOpacity: isParent ? 0.04 : justSaved ? 0.25 : 0.15, // Lighter opacity so new zone stands out
        editable: justSaved,
        draggable: false,
        clickable: true,
        zIndex: isParent ? 0 : justSaved ? 2 : 1 // The new zone still appears on top
      })

      polygon.setMap(map)
      existingZonesPolygonsRef.current.push(polygon)
      if (justSaved) {
        const onEdit = () => {
          if (isDrawingRef.current) return
          const coords = extractCoordinatesFromPath(polygon.getPath())
          const problem = newShapeProblem(coords, zone.coordinates, zone.id || zone._id)
          if (problem) {
            // Refused: redrawn as saved, nothing to confirm.
            setOverlapNotice(`${MOVED_BACK} ${problem}`)
            drawExistingZonesOnMap(google, map)
            return
          }
          setBoundaryError("")
          setSavedZoneChange({ zone, coords })
        }
        const ring = polygon.getPath()
        google.maps.event.addListener(ring, 'set_at', onEdit)
        google.maps.event.addListener(ring, 'insert_at', onEdit)
        google.maps.event.addListener(ring, 'remove_at', onEdit)
      }

      // Add info window on click
      const size = zoneMeasureText(zone.coordinates, zone.unit)
      const infoWindow = new google.maps.InfoWindow({
        content: `
          <div style="padding: 8px;">
            <strong>${zone.name || zone.zoneName || 'Unnamed Zone'}</strong><br/>
            <small>${zone.parentZone?.name ? `Small zone in ${zone.parentZone.name}` : (zone.smallZoneCount ? `Main zone, ${zone.smallZoneCount} small zone(s)` : `Country: ${zone.country || 'N/A'}`)}</small>
            ${size ? `<br/><small>Area: <strong>${size.area}</strong> &nbsp; Perimeter: <strong>${size.perimeter}</strong></small>` : ''}
          </div>
        `
      })

      polygon.addListener('click', (event) => {
        // While drawing, a click on a neighbouring zone is a point of the new
        // one. It used to open this popup instead, so a boundary that touched
        // another zone could not be drawn.
        if (isDrawingRef.current) {
          addPoint(event.latLng)
          return
        }
        infoWindow.setPosition(polygon.getPath().getAt(0))
        infoWindow.open(map)
      })
    })
  }

  // Redraw existing zones when zones data changes or map is ready
  useEffect(() => {
    if (!mapLoading && mapInstanceRef.current && existingZones.length > 0 && window.google) {
      drawExistingZonesOnMap(window.google, mapInstanceRef.current)
    }
  }, [existingZones, mapLoading, formData.zoneType, formData.parentZoneId, recentlySavedZones, isDrawing])

  // Zones drawn earlier in this session, in their colours. Not editable; a
  // click on one while drawing is a point of the new zone, as with saved ones.
  useEffect(() => {
    draftPolygonsRef.current.forEach((p) => p.setMap(null))
    draftPolygonsRef.current = []
    if (mapLoading || !mapInstanceRef.current || !window.google) return
    const google = window.google
    for (const d of drafts) {
      const polygon = new google.maps.Polygon({
        paths: d.coordinates.map((c) => ({ lat: Number(c.latitude), lng: Number(c.longitude) })),
        strokeColor: d.color,
        strokeOpacity: 0.95,
        strokeWeight: draftErrors[d.key] ? 4 : 2,
        fillColor: d.color,
        fillOpacity: 0.3,
        clickable: true,
        zIndex: 2,
      })
      polygon.addListener("click", (event) => {
        if (isDrawingRef.current) addPoint(event.latLng)
      })
      polygon.setMap(mapInstanceRef.current)
      draftPolygonsRef.current.push(polygon)
    }
  }, [drafts, draftErrors, mapLoading])

  const resetCurrentZone = () => {
    resetBoundary()
    setFormData((prev) => ({ ...prev, zoneName: "", color: "" }))
    setHexDraft("")
  }

  const continueAfterCreate = (savedZones, message) => {
    const cityZone = savedZones[0]
    setExistingZones((prev) => [...prev, ...savedZones])
    setRecentlySavedZones(savedZones)
    setDrafts([])
    setDraftErrors({})
    resetCurrentZone()
    if (cityZone.cityId) {
      setFormData((prev) => ({ ...prev, cityId: cityZone.cityId, city: cityZone.city }))
    }
    setSaveMessage(`${message}. You can draw another zone in the same city.`)
  }

  // "Add Another Zone": the zone on the form joins the list, the form is
  // cleared for the next one (next palette colour).
  const addCurrentToDrafts = () => {
    if (!formData.zoneName.trim()) return alert("Enter this zone's name first")
    if (isDrawingRef.current) return alert("Finish Shape before adding another zone")
    if (coordinatesRef.current.length < 3) return alert("Draw at least 3 points for this zone first")
    if (hexDraft.trim() && !normalizeHex(hexDraft)) return alert("Zone colour must be a HEX code like #FF6B00")
    draftKeyRef.current += 1
    // Copied now: React may run the update below after the form is cleared,
    // which put the zone in the list with no boundary.
    const draft = {
      key: `d${draftKeyRef.current}`,
      name: formData.zoneName.trim(),
      color: drawColor,
      coordinates: coordinatesRef.current.map((c) => ({ ...c })),
    }
    setDrafts((prev) => [...prev, draft])
    // A fixed zone's old error moves with it only if the server says so again.
    setDraftErrors((prev) => {
      const { current, ...rest } = prev
      return rest
    })
    resetCurrentZone()
  }

  // Back onto the form to fix it; whatever is on the form goes into the list.
  const editDraft = (key) => {
    if (isDrawingRef.current) return alert("Finish Shape or stop drawing before switching zones")
    const d = drafts.find((x) => x.key === key)
    if (!d) return
    const hasCurrent = formData.zoneName.trim() && coordinatesRef.current.length >= 3
    if (!hasCurrent && (formData.zoneName.trim() || coordinatesRef.current.length)) {
      if (!window.confirm("The zone on the form is not finished and will be discarded. Continue?")) return
    }
    let rest = drafts.filter((x) => x.key !== key)
    if (hasCurrent) {
      draftKeyRef.current += 1
      rest = [...rest, { key: `d${draftKeyRef.current}`, name: formData.zoneName.trim(), color: drawColor, coordinates: coordinatesRef.current.map((c) => ({ ...c })) }]
    }
    setDrafts(rest)
    resetBoundary()
    setFormData((prev) => ({ ...prev, zoneName: d.name, color: d.color }))
    setHexDraft(d.color)
    setDraftErrors((prev) => {
      const { [key]: moved, current, ...others } = prev
      return moved ? { ...others, current: moved } : others
    })
    coordinatesRef.current = d.coordinates
    setCoordinates(d.coordinates)
    if (window.google && mapInstanceRef.current) drawExistingPolygon(window.google, mapInstanceRef.current, d.coordinates)
  }

  const removeDraft = (key) => {
    setDrafts((prev) => prev.filter((x) => x.key !== key))
    setDraftErrors((prev) => {
      const { [key]: _gone, ...rest } = prev
      return rest
    })
  }

  // A new colour repaints the zone being drawn straight away.
  useEffect(() => {
    polygonRef.current?.setOptions({ strokeColor: drawColor, fillColor: drawColor })
    draftPolylineRef.current?.setOptions({ strokeColor: drawColor })
  }, [drawColor])

  const pickColor = (hex) => {
    const normalized = normalizeHex(hex)
    if (!normalized) return
    setFormData((prev) => ({ ...prev, color: normalized }))
    setHexDraft(normalized)
  }

  // Picking a main zone for a small zone brings it into view.
  useEffect(() => {
    if (formData.zoneType !== "small" || !formData.parentZoneId || !mapInstanceRef.current || !window.google) return
    if (isEditMode && coordinates.length >= 3) return
    const parent = existingZones.find((z) => String(z._id || z.id) === formData.parentZoneId)
    const ring = (parent?.coordinates || [])
      .map((c) => ({ lat: Number(c.latitude ?? c.lat), lng: Number(c.longitude ?? c.lng) }))
      .filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lng))
    if (ring.length < 3) return
    const bounds = new window.google.maps.LatLngBounds()
    ring.forEach((p) => bounds.extend(p))
    mapInstanceRef.current.fitBounds(bounds)
  }, [formData.zoneType, formData.parentZoneId, existingZones, mapLoading])

  // Main zones a small zone can go in: zones with no main zone of their own,
  // other than the zone being edited.

  useEffect(() => {
    return () => {
      mapClickListenerRef.current?.remove?.()
      clearPolygonListeners()
    }
  }, [])

  const clearPathMarkers = () => {
    if (pathMarkersRef.current.length > 0) {
      pathMarkersRef.current.forEach(marker => marker.setMap(null))
      pathMarkersRef.current = []
    }
  }

  const clearDraftPath = () => {
    if (draftPolylineRef.current) {
      draftPolylineRef.current.setMap(null)
      draftPolylineRef.current = null
    }
  }

  const clearPolygonListeners = () => {
    if (polygonListenersRef.current.length > 0) {
      polygonListenersRef.current.forEach(listener => listener?.remove?.())
      polygonListenersRef.current = []
    }
  }

  // Every point can be dragged. Clicking the green first point still closes
  // the shape once there are at least three points.
  const createVertexMarker = (google, map, position, index, canClose) => {
    const closer = index === 0 && canClose
    const drawing = isDrawingRef.current
    const polygon = polygonRef.current
    const marker = new google.maps.Marker({
      position,
      map,
      clickable: true,
      draggable: true,
      cursor: "grab",
      icon: {
        path: google.maps.SymbolPath.CIRCLE,
        scale: closer ? 11 : 8,
        fillColor: closer ? "#16a34a" : drawColorRef.current,
        fillOpacity: 1,
        strokeColor: "#ffffff",
        strokeWeight: 2
      },
      zIndex: closer ? 1001 : 1000,
      title: closer ? "Drag to move or click to close the shape" : `Drag point ${index + 1} to move it`
    })
    if (closer) marker.addListener('click', () => handleFinishDrawing())
    if (drawing) {
      const isCurrentDraftPoint = () => isDrawingRef.current && pathMarkersRef.current[index] === marker
      marker.addListener("drag", (event) => {
        if (isCurrentDraftPoint() && event.latLng) {
          draftPolylineRef.current?.getPath().setAt(index, event.latLng)
        }
      })
      marker.addListener("dragend", (event) => {
        if (!isCurrentDraftPoint() || !event.latLng) return
        const moved = {
          latitude: Number(event.latLng.lat().toFixed(6)),
          longitude: Number(event.latLng.lng().toFixed(6)),
        }
        const nextCoords = coordinatesRef.current.map((coord, i) => i === index ? moved : coord)
        // Into another zone (or across one): refused, the point goes back.
        const inside = zonesToAvoid().find((z) => pointWellInsideZone(moved.latitude, moved.longitude, z.coordinates))
        const problem = inside
          ? `it was inside ${inside.name || "another zone"}. Zones can't overlap.`
          : nextCoords.length >= 3 ? newShapeProblem(nextCoords, coordinatesRef.current) : ""
        if (problem) {
          const back = coordinatesRef.current[index]
          marker.setPosition({ lat: Number(back.latitude), lng: Number(back.longitude) })
          updateDraftPath(google, map, coordinatesRef.current)
          setOverlapNotice(`${MOVED_BACK} ${problem}`)
          return
        }
        coordinatesRef.current = nextCoords
        setCoordinates(nextCoords)
        updateDraftPath(google, map, nextCoords)
        checkShapeOverlap(nextCoords)
      })
    } else if (polygon) {
      marker.addListener("dragend", (event) => {
        if (polygonRef.current !== polygon || !event.latLng) return
        const moved = { latitude: Number(event.latLng.lat().toFixed(6)), longitude: Number(event.latLng.lng().toFixed(6)) }
        const nextCoords = coordinatesRef.current.map((coord, i) => i === index ? moved : coord)
        const problem = newShapeProblem(nextCoords, coordinatesRef.current)
        if (problem) {
          // Refused: the point goes back where it was, the shape is unchanged.
          renderPathMarkers(google, map, coordinatesRef.current)
          setOverlapNotice(`${MOVED_BACK} ${problem}`)
          return
        }
        polygon.getPath().setAt(index, event.latLng)
      })
    }
    return marker
  }

  const renderPathMarkers = (google, map, coords) => {
    clearPathMarkers()
    const canClose = isDrawingRef.current && coords.length >= 3

    pathMarkersRef.current = coords
      .map((coord, index) => {
        const lat = typeof coord === 'object' ? (coord.latitude ?? coord.lat) : null
        const lng = typeof coord === 'object' ? (coord.longitude ?? coord.lng) : null
        if (lat === null || lng === null) return null
        return createVertexMarker(google, map, { lat, lng }, index, canClose)
      })
      .filter(Boolean)
  }

  /** One more point of the shape being drawn. */
  // The zones a new shape must stay clear of: every other saved zone, of any
  // city (zones of neighbouring cities can't overlap either), plus the zones
  // already drawn in this session.
  const zonesToAvoid = () => {
    const { zones, drafts: listed } = overlapSourceRef.current
    return [
      ...zones.filter((z) => String(z._id || z.id) !== String(id || "")),
      ...listed,
    ].filter((z) => Array.isArray(z.coordinates) && z.coordinates.length >= 3)
  }

  /**
   * What is wrong with a shape, or "" when nothing is: it overlaps another zone
   * (saved, or drawn earlier in this session), or its edges cross. `exceptId`
   * leaves out a zone being reshaped itself.
   */
  const shapeProblem = (coords, exceptId = null) => {
    if (!coords || coords.length < 3) return ""
    const hits = zonesToAvoid()
      .filter((z) => !exceptId || String(z._id || z.id) !== String(exceptId))
      .filter((z) => zonesOverlap(coords, z.coordinates))
    if (hits.length) {
      return `This shape would overlap ${hits.map((z) => z.name || "another zone").join(", ")}. Zones can't overlap.`
    }
    return shapeCrossesItself(coords) ? "The zone's edges would cross each other." : ""
  }

  // Shape closed or a corner moved: say what is wrong with it, if anything.
  // Points that would make it overlap are refused as they are dragged (below),
  // so this mostly reports shapes loaded that way; the server refuses them too.
  const checkShapeOverlap = (coords) => {
    const problem = shapeProblem(coords)
    setOverlapNotice(problem ? `${problem} Move the points before saving.` : "")
  }
  const MOVED_BACK = "That point was put back:"

  /**
   * What a change to a shape would newly break: an overlap with a zone the
   * shape did not already overlap, or edges that newly cross. A zone saved
   * overlapping before the check existed can still be dragged off its
   * neighbours step by step; saving stays blocked until it no longer overlaps.
   */
  const newShapeProblem = (next, prev, exceptId = null) => {
    const hitsOf = (c) => (c && c.length >= 3 ? zonesToAvoid()
      .filter((z) => !exceptId || String(z._id || z.id) !== String(exceptId))
      .filter((z) => zonesOverlap(c, z.coordinates)) : [])
    const before = new Set(hitsOf(prev).map((z) => String(z._id || z.id || z.name)))
    const added = hitsOf(next).filter((z) => !before.has(String(z._id || z.id || z.name)))
    if (added.length) return `it would overlap ${added.map((z) => z.name || "another zone").join(", ")}. Zones can't overlap.`
    if (next.length >= 3 && shapeCrossesItself(next) && !(prev && prev.length >= 3 && shapeCrossesItself(prev))) return "the edges would cross each other."
    return ""
  }

  const addPoint = (latLng) => {
    if (!isDrawingRef.current || !latLng || !window.google || !mapInstanceRef.current) return
    // A point inside another zone is refused straight away.
    const lat = latLng.lat()
    const lng = latLng.lng()
    const inside = zonesToAvoid().find((z) => pointWellInsideZone(lat, lng, z.coordinates))
    if (inside) {
      setOverlapNotice(`That point is inside ${inside.name || "another zone"}. Zones can't overlap, so place the point outside it.`)
      return
    }
    // The edge to the new point must not cut through another zone either.
    const last = coordinatesRef.current[coordinatesRef.current.length - 1]
    const next = { latitude: lat, longitude: lng }
    const cut = last && zonesToAvoid().find((z) => segmentCrossesZone(last, next, z.coordinates))
    if (cut) {
      setOverlapNotice(`The line to that point would cross ${cut.name || "another zone"}. Zones can't overlap, so go around it.`)
      return
    }
    setOverlapNotice("")
    const nextCoords = [
      ...coordinatesRef.current,
      {
        latitude: parseFloat(latLng.lat().toFixed(6)),
        longitude: parseFloat(latLng.lng().toFixed(6))
      }
    ]
    // Updated now, not after the next render, so quick clicks are not lost.
    coordinatesRef.current = nextCoords
    setCoordinates(nextCoords)
    updateDraftPath(window.google, mapInstanceRef.current, nextCoords)
  }

  const extractCoordinatesFromPath = (path) => {
    const nextCoords = []

    for (let i = 0; i < path.getLength(); i++) {
      const latLng = path.getAt(i)
      nextCoords.push({
        latitude: parseFloat(latLng.lat().toFixed(6)),
        longitude: parseFloat(latLng.lng().toFixed(6))
      })
    }

    return nextCoords
  }

  const updateDraftPath = (google, map, coords) => {
    clearPathMarkers()
    clearDraftPath()

    if (!coords || coords.length === 0) return

    renderPathMarkers(google, map, coords)

    if (coords.length < 2) return

    const path = coords.map(coord => ({
      lat: coord.latitude ?? coord.lat,
      lng: coord.longitude ?? coord.lng
    }))

    draftPolylineRef.current = new google.maps.Polyline({
      path,
      map,
      strokeColor: drawColorRef.current,
      strokeOpacity: 0.9,
      strokeWeight: 3,
      clickable: false
    })
  }

  const attachPolygonEditListeners = (google, map, polygon) => {
    clearPolygonListeners()

    const handlePolygonEdit = () => {
      const nextCoords = extractCoordinatesFromPath(polygon.getPath())
      const problem = newShapeProblem(nextCoords, coordinatesRef.current)
      if (problem && coordinatesRef.current.length >= 3) {
        const before = coordinatesRef.current
        // setPath swaps the path, so listen to the new one again.
        polygon.setPath(before.map((c) => new google.maps.LatLng(Number(c.latitude), Number(c.longitude))))
        attachPolygonEditListeners(google, map, polygon)
        renderPathMarkers(google, map, before)
        setOverlapNotice(`${MOVED_BACK} ${problem}`)
        return
      }
      coordinatesRef.current = nextCoords
      setCoordinates(nextCoords)
      renderPathMarkers(google, map, nextCoords)
      checkShapeOverlap(nextCoords)
      if (isEditMode) reviewBoundaryChange(nextCoords)
    }

    const polygonPath = polygon.getPath()
    polygonListenersRef.current = [
      google.maps.event.addListener(polygonPath, 'set_at', handlePolygonEdit),
      google.maps.event.addListener(polygonPath, 'insert_at', handlePolygonEdit),
      google.maps.event.addListener(polygonPath, 'remove_at', handlePolygonEdit)
    ]
  }

  const drawExistingPolygon = (google, map, coords) => {
    if (!coords || coords.length < 3) {
      debugLog("drawExistingPolygon: Not enough coordinates", coords?.length)
      return
    }

    debugLog("drawExistingPolygon: Drawing polygon with", coords.length, "coordinates")

    // Clear existing polygon
    if (polygonRef.current) {
      polygonRef.current.setMap(null)
    }

    clearPolygonListeners()
    clearPathMarkers()
    clearDraftPath()

    // Convert coordinates to LatLng array
    const path = coords.map(coord => {
      const lat = typeof coord === 'object' ? (coord.latitude ?? coord.lat) : null
      const lng = typeof coord === 'object' ? (coord.longitude ?? coord.lng) : null
      if (lat === null || lng === null) {
        debugError("Invalid coordinate in drawExistingPolygon:", coord)
        return null
      }
      return new google.maps.LatLng(lat, lng)
    }).filter(Boolean)

    if (path.length < 3) {
      debugError("Not enough valid coordinates after conversion")
      return
    }

    // Create polygon
    const polygon = new google.maps.Polygon({
      paths: path,
      strokeColor: drawColorRef.current,
      strokeOpacity: 0.9,
      strokeWeight: 3,
      fillColor: drawColorRef.current,
      fillOpacity: 0.35,
      // Saved zones too: drag a point, or a line's middle to add a point.
      editable: true,
      draggable: false,
      clickable: false
    })

    polygon.setMap(map)
    polygonRef.current = polygon
    
    // Fit map to polygon bounds
    const bounds = new google.maps.LatLngBounds()
    path.forEach(latLng => bounds.extend(latLng))
    map.fitBounds(bounds)
    debugLog("Map fitted to polygon bounds")

    renderPathMarkers(google, map, coords)
    debugLog("drawExistingPolygon: Polygon and markers created successfully")
    attachPolygonEditListeners(google, map, polygon)
    debugLog("Event listeners attached for polygon editing")
  }

  // The boundary that was on the map when Start Drawing was pressed. Drawing a
  // new one used to wipe it at once, so a stray click on Start Drawing lost a
  // saved zone's shape. It now comes back if the new shape is not finished.
  const previousShapeRef = useRef(null)

  const restorePreviousShape = () => {
    const prev = previousShapeRef.current
    previousShapeRef.current = null
    if (!prev || prev.length < 3 || !window.google || !mapInstanceRef.current) return false
    clearDraftPath()
    coordinatesRef.current = prev
    setCoordinates(prev)
    drawExistingPolygon(window.google, mapInstanceRef.current, prev)
    checkShapeOverlap(prev)
    return true
  }

  const toggleDrawingMode = () => {
    if (isDrawing) {
      // Stopping with a usable shape closes it; it used to leave an open line
      // on the map while the panel said "ready to save".
      if (coordinatesRef.current.length >= 3) {
        previousShapeRef.current = null
        handleFinishDrawing()
        return
      }
      isDrawingRef.current = false
      setIsDrawing(false)
      // Stopped before a new shape was finished: put the old boundary back.
      restorePreviousShape()
    } else {
      const existing = coordinatesRef.current
      if (existing.length >= 3) {
        const ok = window.confirm(
          `This zone already has a boundary (${existing.length} points).\n\n` +
            "To change it, drag its points on the map instead.\n\n" +
            "Draw a new boundary to replace it? The current one comes back if you stop before finishing the new shape.",
        )
        if (!ok) return
        previousShapeRef.current = existing
      } else {
        previousShapeRef.current = null
      }
      if (polygonRef.current) {
        polygonRef.current.setMap(null)
        polygonRef.current = null
      }
      clearPolygonListeners()
      clearDraftPath()
      clearPathMarkers()
      coordinatesRef.current = []
      setCoordinates([])
      isDrawingRef.current = true
      setIsDrawing(true)
    }
  }

  const handleFinishDrawing = () => {
    if (!window.google || !mapInstanceRef.current || coordinatesRef.current.length < 3) return

    // The new shape replaces the old one for good.
    previousShapeRef.current = null
    // Off first, so the closed shape's points are drawn as plain points.
    isDrawingRef.current = false
    setIsDrawing(false)
    drawExistingPolygon(window.google, mapInstanceRef.current, coordinatesRef.current)
    checkShapeOverlap(coordinatesRef.current)
    if (isEditMode) reviewBoundaryChange(coordinatesRef.current)
  }

  const reviewBoundaryChange = (coords) => {
    const saved = savedBoundaryRef.current
    if (saved.length === coords.length && coords.every((point, index) =>
      point.latitude === saved[index].latitude && point.longitude === saved[index].longitude
    )) {
      setBoundaryChange(null)
      return
    }
    setBoundaryError("")
    setBoundaryChange(coords)
  }

  const cancelBoundaryChange = () => {
    const saved = savedBoundaryRef.current
    coordinatesRef.current = saved
    setCoordinates(saved)
    setBoundaryChange(null)
    setBoundaryError("")
    setConfirmOpen(false)
    if (window.google && mapInstanceRef.current) {
      drawExistingPolygon(window.google, mapInstanceRef.current, saved)
      checkShapeOverlap(saved)
    }
  }

  // Cancel: the zone goes back to its saved shape.
  const cancelSavedZoneChange = () => {
    setSavedZoneChange(null)
    setBoundaryError("")
    setConfirmOpen(false)
    if (window.google && mapInstanceRef.current) drawExistingZonesOnMap(window.google, mapInstanceRef.current)
  }

  // Confirm: save the dragged shape. A save from an old copy is refused by the
  // server (expectedUpdatedAt), like any other zone edit.
  const confirmSavedZoneChange = async () => {
    if (!savedZoneChange || loading) return
    const { zone, coords } = savedZoneChange
    const zoneId = String(zone.id || zone._id)
    setLoading(true)
    setBoundaryError("")
    try {
      const response = await adminAPI.updateZone(zoneId, {
        coordinates: coords,
        ...(zone.updatedAt ? { expectedUpdatedAt: zone.updatedAt } : {}),
      })
      const { zone: saved, restaurantsOutside = [] } = response.data.data
      const swap = (list) => list.map((z) => (String(z.id || z._id) === zoneId ? { ...z, ...saved } : z))
      setExistingZones(swap)
      setRecentlySavedZones(swap)
      setSavedZoneChange(null)
      setConfirmOpen(false)
      setSaveMessage(restaurantsOutside.length
        ? `${saved.name || zone.name} saved. ${restaurantsOutside.length} assigned restaurant(s) are now outside its boundary.`
        : `${saved.name || zone.name} boundary saved.`)
    } catch (error) {
      setBoundaryError(error?.response?.data?.message || "Could not save the boundary. Try again or cancel.")
    } finally {
      setLoading(false)
    }
  }

  // Enter closes the shape while drawing.
  useEffect(() => {
    if (!isDrawing) return undefined
    const onKey = (e) => {
      if (e.key !== "Enter") return
      const tag = String(e.target?.tagName || "").toLowerCase()
      if (tag === "input" || tag === "textarea" || tag === "select") return
      e.preventDefault()
      handleFinishDrawing()
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [isDrawing])

  const handleUndoLastPoint = () => {
    if (!window.google || !mapInstanceRef.current || coordinatesRef.current.length === 0) return

    const nextCoords = coordinatesRef.current.slice(0, -1)
    coordinatesRef.current = nextCoords
    setCoordinates(nextCoords)
    updateDraftPath(window.google, mapInstanceRef.current, nextCoords)
  }

  const clearDrawing = () => {
    // Clear while drawing a replacement only drops the new points: the old
    // boundary comes back. Clearing a finished boundary asks first.
    if (isDrawingRef.current && previousShapeRef.current) {
      isDrawingRef.current = false
      setIsDrawing(false)
      restorePreviousShape()
      return
    }
    if (!isDrawingRef.current && coordinatesRef.current.length >= 3) {
      if (!window.confirm("Remove this zone's boundary from the map? You will need to draw it again before saving.")) return
    }
    resetBoundary()
  }

  const resetBoundary = () => {
    previousShapeRef.current = null
    coordinatesRef.current = []
    isDrawingRef.current = false
    setOverlapNotice("")
    if (polygonRef.current) {
      polygonRef.current.setMap(null)
      polygonRef.current = null
    }
    clearPolygonListeners()
    clearPathMarkers()
    clearDraftPath()
    setIsDrawing(false)
    setCoordinates([])
  }

  const handleInputChange = (field, value) => {
    setFormData(prev => ({
      ...prev,
      [field]: value
    }))
  }

  const handleLocationSearchChange = (value) => {
    setLocationSearch(value)
    setShowSuggestions(true)

    if (suggestionsDebounceRef.current) {
      clearTimeout(suggestionsDebounceRef.current)
      suggestionsDebounceRef.current = null
    }

    const query = String(value || "").trim()
    if (!query || !autocompleteServiceRef.current || !window.google?.maps?.places?.PlacesServiceStatus) {
      setSearchSuggestions([])
      return
    }

    suggestionsDebounceRef.current = setTimeout(() => {
      autocompleteServiceRef.current.getPlacePredictions(
        {
          input: query,
          componentRestrictions: { country: "in" },
          types: ["geocode"],
        },
        (predictions = [], status) => {
          const ok = status === window.google?.maps?.places?.PlacesServiceStatus?.OK
          setSearchSuggestions(ok ? predictions.slice(0, 6) : [])
        },
      )
    }, 180)
  }

  const handleSuggestionSelect = (suggestion) => {
    if (!suggestion?.place_id || !placesServiceRef.current) return

    placesServiceRef.current.getDetails(
      {
        placeId: suggestion.place_id,
        fields: ["geometry", "formatted_address", "name"],
      },
      (place, status) => {
        if (
          status === window.google?.maps?.places?.PlacesServiceStatus?.OK &&
          place?.geometry?.location &&
          mapInstanceRef.current
        ) {
          const location = place.geometry.location
          mapInstanceRef.current.setCenter(location)
          mapInstanceRef.current.setZoom(15)
          setLocationSearch(place.formatted_address || place.name || "")
          setSearchSuggestions([])
          setShowSuggestions(false)
        }
      },
    )
  }

  // "Save All Zones": the listed drafts plus the zone on the form (if any).
  // The server saves all of them or none, naming each one to fix.
  const handleSaveAll = async () => {
    const isSmall = formData.zoneType === "small"
    if (isSmall && !formData.parentZoneId) return alert("Pick the main zone these small zones are inside")
    if (!isSmall && !formData.cityId) return alert("Pick the city these zones are in. A new city is added in Cities.")
    const hasCurrent = formData.zoneName.trim() || coordinatesRef.current.length > 0
    if (hasCurrent && hexDraft.trim() && !normalizeHex(hexDraft)) return alert("Zone colour must be a HEX code like #FF6B00")
    const list = [
      ...drafts,
      ...(hasCurrent
        ? [{ key: "current", name: formData.zoneName.trim(), color: drawColor, coordinates: coordinatesRef.current }]
        : []),
    ]
    try {
      setLoading(true)
      setDraftErrors({})
      const body = {
        country: formData.country,
        unit: formData.unit || "kilometer",
        ...(isSmall
          ? { parentZoneId: formData.parentZoneId }
          : { cityId: formData.cityId }),
        codEnabled: formData.codEnabled === "on" ? true : formData.codEnabled === "off" ? false : null,
        codMinDeliveredOrders: Number(formData.codMinDeliveredOrders) || 0,
        zones: list.map((z) => ({
          name: z.name,
          color: z.color,
          coordinates: z.coordinates.map((c) => ({ latitude: parseFloat(c.latitude), longitude: parseFloat(c.longitude) })),
        })),
      }
      const response = await adminAPI.createZonesBulk(body)
      continueAfterCreate(response.data.data.zones, response.data.message)
    } catch (error) {
      const errors = error?.response?.data?.data?.errors
      if (Array.isArray(errors) && errors.length) {
        // Each problem against its zone; every draft stays as drawn.
        setDraftErrors(Object.fromEntries(errors.filter((x) => list[x.index]).map((x) => [list[x.index].key, x.message])))
        alert(
          `${error.response.data.message}\n\n` +
            errors.map((x) => `• ${x.name || `Zone ${x.index + 1}`}: ${x.message}`).join("\n"),
        )
      } else {
        alert(error?.response?.data?.message || "Could not save the zones. Please try again.")
      }
    } finally {
      setLoading(false)
    }
  }

  // The shape on the form can't be saved while it overlaps or crosses itself.
  // Of the shape as drawn so far, closed back to its first point.
  const measure = zoneMeasureText(coordinates, formData.unit)
  const shapeBlock = !isDrawing && coordinates.length >= 3 ? shapeProblem(coordinates) : ""

  const handleSubmit = async (e, { confirmed = false } = {}) => {
    e?.preventDefault?.()
    if (loading) return
    // A saved zone on this Add page was reshaped and nothing new is on the
    // form: Save Zone saves that change, after one confirm.
    const formEmpty = !formData.zoneName.trim() && coordinates.length === 0 && drafts.length === 0
    if (!isEditMode && savedZoneChange && formEmpty) {
      setBoundaryError("")
      setConfirmOpen(true)
      return
    }
    setSaveMessage("")
    if (isDrawingRef.current) return alert("Finish Shape before saving")
    if (shapeBlock) return alert(shapeBlock + " Move the points before saving.")

    if (!isEditMode && drafts.length > 0) return handleSaveAll()

    if (!formData.zoneName) {
      alert("Please enter a zone name")
      return
    }

    if (!formData.country) {
      alert("Please select a country")
      return
    }

    if (coordinates.length < 3) {
      alert("Please draw at least 3 points on the map to create a zone")
      return
    }

    if (hexDraft.trim() && !normalizeHex(hexDraft)) {
      alert("Zone colour must be a HEX code like #FF6B00")
      return
    }

    // The boundary was moved: ask once, now, then save everything together.
    if (isEditMode && boundaryChange && !confirmed) {
      setBoundaryError("")
      setConfirmOpen(true)
      return
    }
    setConfirmOpen(false)

    try {
      setLoading(true)
      
      const isSmall = formData.zoneType === "small"
      if (isSmall && !formData.parentZoneId) {
        alert("Pick the main zone this small zone is inside")
        setLoading(false)
        return
      }
      // A small zone takes its main zone's city.
      if (!isSmall && !formData.cityId) {
        alert("Pick the city this zone is in. A new city is added in Cities.")
        setLoading(false)
        return
      }

      if (!coordinates || coordinates.length < 3) {
        alert("Please draw at least 3 points on the map")
        setLoading(false)
        return
      }

      // Ensure coordinates have correct format
      const validCoordinates = coordinates.map(coord => {
        if (typeof coord === 'object' && coord.latitude !== undefined && coord.longitude !== undefined) {
          return {
            latitude: parseFloat(coord.latitude),
            longitude: parseFloat(coord.longitude)
          }
        }
        return coord
      })

      const zoneData = {
        name: formData.zoneName,
        zoneName: formData.zoneName,
        country: formData.country,
        unit: formData.unit || "kilometer",
        coordinates: validCoordinates,
        // Always an existing city, by id: cities are made in Cities.
        ...(isSmall ? {} : { cityId: formData.cityId }),
        parentZoneId: isSmall ? formData.parentZoneId : null,
        // Three states, and null is one of them: "not decided here, follow
        // the platform". Sending false instead would switch COD off in every
        // zone anyone edits.
        codEnabled:
          formData.codEnabled === "on" ? true : formData.codEnabled === "off" ? false : null,
        codMinDeliveredOrders: Number(formData.codMinDeliveredOrders) || 0,
        color: drawColor,
        // Only a new zone starts switched on. Sending it on edit switched a
        // paused zone back on whenever anyone changed, say, its colour.
        ...(isEditMode ? {} : { isActive: true }),
        ...(isEditMode && loadedVersion ? { expectedUpdatedAt: loadedVersion } : {}),
      }

      debugLog("Sending zone data:", zoneData)

      if (isEditMode && id) {
        // Update existing zone
        const response = await adminAPI.updateZone(id, zoneData)
        debugLog("Zone updated successfully:", response)
        const outside = response?.data?.data?.restaurantsOutside || []
        if (outside.length) {
          const names = outside.slice(0, 5).map((r) => r.name).join(", ")
          const more = outside.length > 5 ? ` and ${outside.length - 5} more` : ""
          toast.warning(
            `Zone updated. ${outside.length} restaurant${outside.length === 1 ? " is" : "s are"} now outside its boundary: ${names}${more}. ` +
              "They still belong to this zone; move them or widen the zone if that's wrong.",
            { duration: 20000, closeButton: true },
          )
        } else {
          toast.success("Zone updated successfully!")
        }
      } else {
        // Create new zone
        const response = await adminAPI.createZone(zoneData)
        debugLog("Zone created successfully:", response)
        continueAfterCreate([response.data.data.zone], response.data.message)
        return
      }
      navigate("/admin/food/zone-setup")
    } catch (error) {
      debugError("Error creating zone:", error)
      
      // Handle different types of errors
      let errorMessage = "Failed to create zone. Please try again."
      
      if (error.code === 'ERR_NETWORK' || error.message === 'Network Error' || !error.response) {
        // Network error - backend not running or CORS issue
        errorMessage = "Cannot connect to server. Please make sure the backend server is running."
        debugError("Network error: Backend server might not be running")
      } else if (error.response) {
        // API error with response
        errorMessage = error.response.data?.message || 
                      error.response.data?.error || 
                      error.message || 
                      `Server error: ${error.response.status}`
        debugError("API error:", error.response.data)
        debugError("Error status:", error.response.status)
      } else {
        // Other errors
        errorMessage = error.message || errorMessage
      }
      
      alert(errorMessage)
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="min-h-screen bg-slate-50">
      <div className="p-4 lg:p-6 max-w-7xl mx-auto">
        {/* Header */}
        <div className="flex items-center gap-4 mb-6">
          <button
            onClick={() => navigate("/admin/food/zone-setup")}
            className="p-2 hover:bg-slate-200 rounded-lg transition-colors"
          >
            <ArrowLeft className="w-5 h-5 text-slate-600" />
          </button>
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-lg bg-red-500 flex items-center justify-center">
              <MapPin className="w-5 h-5 text-white" />
            </div>
            <div>
              <h1 className="text-2xl font-bold text-slate-900">
                {isEditMode ? "Edit Zone" : "Add New Zone"}
              </h1>
              <p className="text-sm text-slate-600">
                {isEditMode ? "Update delivery zone for customer" : "Create a delivery zone for customer"}
              </p>
            </div>
          </div>
        </div>

        {saveMessage && (
          <div className="mb-4 rounded-lg bg-emerald-50 p-3 text-sm text-emerald-800">
            <p role="status">{saveMessage}</p>
            {recentlySavedZones.map((zone) => (
              <a key={zone.id} href={`/admin/food/zone-setup/edit/${zone.id}`} className="mr-4 inline-block font-medium underline">
                Edit {zone.name}
              </a>
            ))}
          </div>
        )}
        {!confirmOpen && (boundaryChange || savedZoneChange) && (
          // Floats, so the map does not jump while points are being moved.
          <div role="status" className="fixed bottom-4 left-1/2 z-40 flex w-[min(92vw,640px)] -translate-x-1/2 flex-wrap items-center gap-3 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 shadow-lg">
            <p className="flex-1">
              {savedZoneChange
                ? `The boundary of ${savedZoneChange.zone.name || savedZoneChange.zone.zoneName} has unsaved changes.`
                : "The boundary has unsaved changes. Adjust all the points, then click Save Zone."}
            </p>
            {savedZoneChange && (
              <button type="button" onClick={() => { setBoundaryError(""); setConfirmOpen(true) }} className="rounded-lg bg-blue-600 px-3 py-1.5 text-white">
                Save changes
              </button>
            )}
            <button type="button" onClick={savedZoneChange ? cancelSavedZoneChange : cancelBoundaryChange} className="rounded-lg border border-amber-300 bg-white px-3 py-1.5">
              Undo changes
            </button>
          </div>
        )}
        <Dialog open={confirmOpen && Boolean(boundaryChange || savedZoneChange)} onOpenChange={(open) => {
          // Closing keeps the moved points; Undo changes puts them back.
          if (!open && !loading) setConfirmOpen(false)
        }}>
          <DialogContent className="max-w-md bg-white p-6">
            <DialogTitle className="pr-10 leading-snug">
              You have made changes to {savedZoneChange ? (savedZoneChange.zone.name || savedZoneChange.zone.zoneName) : savedNameRef.current}. Do you want to save changes?
            </DialogTitle>
            {boundaryError && <p role="alert" className="mt-3 text-sm text-red-700">{boundaryError}</p>}
            <DialogFooter className="mt-6">
              <button type="button" disabled={loading} onClick={() => setConfirmOpen(false)} className="rounded-lg border px-4 py-2">Cancel</button>
              <button type="button" disabled={loading} onClick={savedZoneChange ? confirmSavedZoneChange : () => handleSubmit(null, { confirmed: true })} className="rounded-lg bg-blue-600 px-4 py-2 text-white disabled:opacity-50">
                {loading ? "Saving..." : "Confirm"}
              </button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
        <form onSubmit={handleSubmit}>
          <div className="grid grid-cols-1 gap-6 xl:h-[calc(100vh-220px)] xl:grid-rows-[2fr_3fr]">
            <div className="bg-white rounded-2xl shadow-sm border border-slate-200 p-6">
              <div className="mb-5">
                <h2 className="text-lg font-semibold text-slate-900">Zone Details</h2>
                <p className="mt-1 text-sm text-slate-500">
                  Add the zone information first, then create the delivery boundary below.
                </p>
              </div>

              <div className="grid grid-cols-1 gap-4 xl:grid-cols-3">
                <div>
                  <label className="block text-sm font-semibold text-slate-700 mb-2">
                    Country <span className="text-red-500">*</span>
                  </label>
                  <select
                    value={formData.country}
                    onChange={(e) => handleInputChange("country", e.target.value)}
                    className="w-full rounded-xl border border-slate-300 bg-white px-4 py-3 text-slate-700 focus:outline-none focus:ring-2 focus:ring-blue-500"
                    required
                  >
                    <option value="India">India</option>
                  </select>
                </div>

                <div>
                  <label className="block text-sm font-semibold text-slate-700 mb-2">
                    Create Zone name <span className="text-red-500">*</span>
                  </label>
                  <input
                    type="text"
                    value={formData.zoneName}
                    onChange={(e) => handleInputChange("zoneName", e.target.value)}
                    placeholder="Enter zone name"
                    className="w-full rounded-xl border border-slate-300 bg-white px-4 py-3 text-slate-700 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-500"
                    required
                  />
                </div>

                <div>
                  <label className="block text-sm font-semibold text-slate-700 mb-2">
                    Zone colour <span className="text-red-500">*</span>
                  </label>
                  <div className="flex items-center gap-2">
                    <input
                      type="color"
                      value={drawColor}
                      onChange={(e) => pickColor(e.target.value)}
                      aria-label="Pick a custom zone colour"
                      className="h-12 w-12 shrink-0 cursor-pointer rounded-xl border border-slate-300 bg-white p-1"
                    />
                    <input
                      type="text"
                      value={hexDraft || drawColor}
                      onChange={(e) => {
                        setHexDraft(e.target.value)
                        const hex = normalizeHex(e.target.value)
                        if (hex) setFormData((prev) => ({ ...prev, color: hex }))
                      }}
                      maxLength={7}
                      placeholder="#FF6B00"
                      aria-label="Zone colour HEX code"
                      className={`w-full rounded-xl border bg-white px-4 py-3 font-mono uppercase text-slate-700 focus:outline-none focus:ring-2 focus:ring-blue-500 ${
                        hexDraft.trim() && !normalizeHex(hexDraft) ? "border-red-400" : "border-slate-300"
                      }`}
                    />
                  </div>
                  <div className="mt-2 flex flex-wrap gap-1.5" role="radiogroup" aria-label="Preset zone colours">
                    {ZONE_PALETTE.map((p) => (
                      <button
                        key={p.hex}
                        type="button"
                        role="radio"
                        aria-checked={drawColor === p.hex}
                        title={`${p.name} ${p.hex}`}
                        onClick={() => pickColor(p.hex)}
                        className={`h-6 w-6 rounded-full border-2 transition-transform hover:scale-110 ${
                          drawColor === p.hex ? "border-slate-900 ring-2 ring-offset-1 ring-slate-400" : "border-white shadow"
                        }`}
                        style={{ backgroundColor: p.hex }}
                      />
                    ))}
                  </div>
                  <p className="mt-1 text-xs text-slate-500">
                    {hexDraft.trim() && !normalizeHex(hexDraft)
                      ? "Enter a HEX code like #FF6B00."
                      : "Shown on the maps, the zone list and the rider form. Changing it changes nothing else."}
                  </p>
                </div>

                <div>
                  <label className="block text-sm font-semibold text-slate-700 mb-2">
                    City <span className="text-red-500">*</span>
                  </label>
                  <select
                    value={formData.cityId}
                    onChange={(e) => {
                      const c = cityOptions.find((x) => String(x.id || x._id) === e.target.value)
                      setFormData((prev) => ({ ...prev, cityId: e.target.value, city: c?.name || "" }))
                    }}
                    className="w-full rounded-xl border border-slate-300 bg-white px-4 py-3 text-slate-700 focus:outline-none focus:ring-2 focus:ring-blue-500"
                    required
                  >
                    <option value="">Choose a city…</option>
                    {cityOptions
                      // Switched-off cities take no new zones; a zone already in one keeps it.
                      .filter((c) => c.isActive || String(c.id || c._id) === String(formData.cityId))
                      .map((c) => (
                        <option key={c.id || c._id} value={c.id || c._id}>
                          {c.name}{c.state ? `, ${c.state}` : ""} ({c.zoneCount || 0} zone{c.zoneCount === 1 ? "" : "s"}){c.isActive ? "" : " — inactive"}
                        </option>
                      ))}
                  </select>
                  <p className="mt-1 text-xs text-slate-500">
                    A city has many zones; this zone is one area of it. City missing?{" "}
                    <Link to="/admin/food/cities" className="text-blue-700 underline">Add it in Cities</Link>
                    , then come back to add the zone.
                  </p>
                  {cityLoadError ? <p className="mt-1 text-xs text-red-600">{cityLoadError}</p> : null}
                </div>

                <div>
                  <label className="block text-sm font-semibold text-slate-700 mb-2">
                    Cash on delivery
                  </label>
                  <select
                    value={formData.codEnabled}
                    onChange={(e) => handleInputChange("codEnabled", e.target.value)}
                    className="w-full rounded-xl border border-slate-300 bg-white px-4 py-3 text-slate-700 focus:outline-none focus:ring-2 focus:ring-blue-500"
                  >
                    <option value="">{formData.zoneType === "small" ? "Follow the main zone" : "Follow the platform setting"}</option>
                    <option value="on">On in this zone</option>
                    <option value="off">Off in this zone</option>
                  </select>
                  <p className="mt-1 text-xs text-slate-500">
                    The platform switch still wins: if COD is off globally, it is off here
                    whatever this says.
                  </p>
                </div>

                <div>
                  <label className="block text-sm font-semibold text-slate-700 mb-2">
                    Delivered orders before COD
                  </label>
                  <input
                    type="number"
                    min="0"
                    step="1"
                    value={formData.codMinDeliveredOrders}
                    onChange={(e) => handleInputChange("codMinDeliveredOrders", e.target.value)}
                    className="w-full rounded-xl border border-slate-300 bg-white px-4 py-3 text-slate-700 focus:outline-none focus:ring-2 focus:ring-blue-500"
                  />
                  <p className="mt-1 text-xs text-slate-500">
                    0 offers it to everyone. Counted across the whole platform, so a
                    regular customer ordering here for the first time is not treated as
                    new. Cancelled orders do not count.
                  </p>
                </div>

                <div>
                  <label className="block text-sm font-semibold text-slate-700 mb-2">
                    Select Unit <span className="text-red-500">*</span>
                  </label>
                  <select
                    value={formData.unit}
                    onChange={(e) => handleInputChange("unit", e.target.value)}
                    className="w-full rounded-xl border border-slate-300 bg-white px-4 py-3 text-slate-700 focus:outline-none focus:ring-2 focus:ring-blue-500"
                    required
                  >
                    <option value="kilometer">Kilometers (km)</option>
                    <option value="miles">Miles (mi)</option>
                  </select>
                </div>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-6 xl:min-h-0 xl:grid-cols-[30%_70%]">
              <div className="space-y-4">
                <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
                  <p className="text-xs font-semibold uppercase tracking-[0.18em] text-slate-500">Quick Actions</p>
                  <div className="mt-4 flex flex-col gap-3">
                    <div className="inline-flex w-full items-center rounded-xl border border-slate-200 bg-slate-50 p-1">
                      <button
                        type="button"
                        onClick={toggleDrawingMode}
                        className={`inline-flex w-full items-center justify-center gap-2 rounded-lg px-4 py-3 text-sm font-medium transition-colors ${
                          isDrawing
                            ? "bg-red-600 text-white shadow-sm hover:bg-red-700"
                            : "bg-white text-slate-700 hover:bg-slate-100"
                        }`}
                      >
                        <Shapes className="w-4 h-4" />
                        <span>{isDrawing ? "Stop Drawing" : coordinates.length >= 3 ? "Redraw Boundary" : "Start Drawing"}</span>
                      </button>
                    </div>
                    {isDrawing && coordinates.length > 0 && (
                      <button
                        type="button"
                        onClick={handleUndoLastPoint}
                        className="inline-flex w-full items-center justify-center gap-2 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm font-medium text-amber-700 transition-colors hover:bg-amber-100"
                      >
                        <span>Undo Point</span>
                      </button>
                    )}
                    {isDrawing && (
                      <button
                        type="button"
                        onClick={handleFinishDrawing}
                        disabled={coordinates.length < 3}
                        className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-600 px-4 py-3 text-sm font-medium text-white shadow-sm transition-colors hover:bg-emerald-700 disabled:cursor-not-allowed disabled:bg-emerald-200 disabled:text-emerald-50 disabled:shadow-none"
                      >
                        <span>Finish Shape</span>
                      </button>
                    )}
                    {coordinates.length > 0 && (
                      <button
                        type="button"
                        onClick={clearDrawing}
                        className="inline-flex w-full items-center justify-center gap-2 rounded-xl border border-slate-200 bg-white px-4 py-3 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-50"
                      >
                        <X className="w-4 h-4" />
                        <span>Clear</span>
                      </button>
                    )}
                    {!isEditMode && !isDrawing && coordinates.length >= 3 && (
                      <button
                        type="button"
                        onClick={addCurrentToDrafts}
                        className="inline-flex w-full items-center justify-center gap-2 rounded-xl border border-blue-200 bg-blue-50 px-4 py-3 text-sm font-medium text-blue-700 transition-colors hover:bg-blue-100"
                      >
                        <Plus className="w-4 h-4" />
                        <span>Add Another Zone</span>
                      </button>
                    )}
                  </div>
                </div>

                {!isEditMode && (drafts.length > 0 || draftErrors.current) ? (
                  <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
                    <p className="text-xs font-semibold uppercase tracking-[0.18em] text-slate-500">
                      Zones in this list ({drafts.length})
                    </p>
                    <p className="mt-1 text-xs text-slate-500">
                      Saved together with the zone on the form when you press Save All Zones. Same city and settings for all.
                    </p>
                    <ul className="mt-3 space-y-2">
                      {drafts.map((d) => (
                        <li
                          key={d.key}
                          className={`rounded-xl border px-3 py-2 ${draftErrors[d.key] ? "border-red-300 bg-red-50" : "border-slate-200"}`}
                        >
                          <div className="flex items-center gap-2">
                            <span className="inline-block h-3.5 w-3.5 shrink-0 rounded-full border border-slate-300" style={{ backgroundColor: d.color }} />
                            <span className="min-w-0 flex-1 truncate text-sm font-medium text-slate-900">{d.name}</span>
                            <span className="text-xs text-slate-500">{zoneMeasureText(d.coordinates, formData.unit)?.area}</span>
                            <button type="button" onClick={() => editDraft(d.key)} className="text-xs font-medium text-blue-700 hover:underline">
                              Edit
                            </button>
                            <button type="button" onClick={() => removeDraft(d.key)} className="text-xs font-medium text-red-600 hover:underline">
                              Remove
                            </button>
                          </div>
                          {draftErrors[d.key] ? <p className="mt-1 text-xs text-red-700">{draftErrors[d.key]}</p> : null}
                        </li>
                      ))}
                    </ul>
                    {draftErrors.current ? (
                      <p className="mt-3 rounded-xl border border-red-300 bg-red-50 px-3 py-2 text-xs text-red-700">
                        Zone on the form{formData.zoneName ? ` (${formData.zoneName})` : ""}: {draftErrors.current}
                      </p>
                    ) : null}
                  </div>
                ) : null}

                <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
                  <p className="text-xs font-semibold uppercase tracking-[0.18em] text-slate-500">Editor Status</p>
                  <div className="mt-4 grid grid-cols-2 gap-3">
                    <div className="rounded-xl bg-slate-50 p-3">
                      <p className="text-[11px] font-medium text-slate-500">Points</p>
                      <p className="mt-1 text-2xl font-semibold text-slate-900">{coordinates.length}</p>
                    </div>
                    <div className="rounded-xl bg-slate-50 p-3">
                      <p className="text-[11px] font-medium text-slate-500">Mode</p>
                      <p className="mt-1 text-sm font-semibold text-slate-900">
                        {isDrawing ? "Drawing" : coordinates.length >= 3 ? "Editable" : "Idle"}
                      </p>
                    </div>
                    <div className="rounded-xl bg-slate-50 p-3">
                      <p className="text-[11px] font-medium text-slate-500">Area</p>
                      <p className="mt-1 text-sm font-semibold text-slate-900">{measure?.area || "-"}</p>
                    </div>
                    <div className="rounded-xl bg-slate-50 p-3">
                      <p className="text-[11px] font-medium text-slate-500">Perimeter</p>
                      <p className="mt-1 text-sm font-semibold text-slate-900">{measure?.perimeter || "-"}</p>
                    </div>
                  </div>
                  <p className={`mt-4 text-sm font-medium ${isDrawing || coordinates.length < 3 || shapeBlock ? "text-amber-700" : "text-emerald-700"}`}>
                    {coordinates.length < 3
                      ? "Minimum 3 points required"
                      : shapeBlock
                        ? "Fix the shape before saving"
                        : isDrawing ? "Add more points or select Finish Shape" : "Polygon ready to save"}
                  </p>
                  {overlapNotice ? (
                    <p role="alert" className={`mt-2 rounded-lg border px-3 py-2 text-xs ${overlapNotice.startsWith(MOVED_BACK) ? "border-amber-200 bg-amber-50 text-amber-800" : "border-red-200 bg-red-50 text-red-700"}`}>
                      {overlapNotice}
                    </p>
                  ) : null}
                </div>

                <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
                  <p className="text-xs font-semibold uppercase tracking-[0.18em] text-slate-500">Editing Tips</p>
                  <div className="mt-3 space-y-3 text-sm leading-6 text-slate-600">
                    <p>Use Start Drawing to begin a new boundary. To change a saved one, drag its points; Redraw Boundary replaces it.</p>
                    <p>Use Undo Point to remove the most recent click.</p>
                    <p>Drag any point to adjust the boundary while drawing. Click the green first point, press Enter, or select Finish Shape to close it.</p>
                    <p>Then drag the polygon's points directly on the map.</p>
                  </div>
                </div>
              </div>

              <div className="bg-white rounded-2xl shadow-sm border border-slate-200 p-5 xl:min-h-0">
                <div className="flex flex-col gap-4 h-full">
                  <div>
                    <h2 className="text-xl font-semibold text-slate-900">Draw Zone on Map</h2>
                    <p className="mt-1 text-sm text-slate-500">
                      Search a location, place points, close the shape, then edit the polygon directly.
                    </p>
                  </div>

                  <div className="flex flex-col gap-3 lg:flex-row lg:items-center">
                    <div className="relative w-full lg:max-w-[420px]">
                      <Search className="absolute left-3 top-1/2 transform -translate-y-1/2 w-5 h-5 text-slate-400" />
                      <input
                        ref={autocompleteInputRef}
                        type="text"
                        placeholder="Search location on map..."
                        value={locationSearch}
                        onChange={(e) => handleLocationSearchChange(e.target.value)}
                        onFocus={() => {
                          if (searchSuggestions.length > 0) setShowSuggestions(true)
                        }}
                        onBlur={() => {
                          setTimeout(() => setShowSuggestions(false), 150)
                        }}
                        className="w-full rounded-xl border border-slate-300 bg-white py-3 pl-10 pr-4 text-sm text-slate-700 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-500"
                      />
                      {showSuggestions && searchSuggestions.length > 0 && (
                        <div className="absolute left-0 right-0 top-full mt-2 rounded-2xl border border-slate-200 bg-white shadow-[0_18px_48px_rgba(15,23,42,0.14)] z-50 overflow-hidden">
                          {searchSuggestions.map((suggestion) => (
                            <button
                              key={suggestion.place_id}
                              type="button"
                              onMouseDown={(event) => {
                                event.preventDefault()
                                handleSuggestionSelect(suggestion)
                              }}
                              className="w-full px-4 py-3 text-left hover:bg-slate-50 transition-colors border-b border-slate-100 last:border-b-0"
                            >
                              <span className="flex items-start gap-3">
                                <MapPin className="w-4 h-4 text-slate-400 mt-0.5 shrink-0" />
                                <span className="min-w-0">
                                  <span className="block text-sm font-medium text-slate-900 truncate">
                                    {suggestion.structured_formatting?.main_text || suggestion.description}
                                  </span>
                                  <span className="block text-xs text-slate-500 truncate">
                                    {suggestion.structured_formatting?.secondary_text || suggestion.description}
                                  </span>
                                </span>
                              </span>
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                    <button
                      type="submit"
                      disabled={
                        loading ||
                        isDrawing ||
                        Boolean(shapeBlock) ||
                        !formData.country ||
                        (!isEditMode && drafts.length > 0 ? false : coordinates.length < 3 || !formData.zoneName)
                      }
                      className="inline-flex items-center justify-center gap-2 rounded-xl bg-blue-600 px-5 py-3 text-sm font-medium text-white shadow-sm transition-colors hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {loading ? (
                        <>
                          <div className="animate-spin rounded-full h-4 w-4 border-b-2 border-white"></div>
                          <span>Saving...</span>
                        </>
                      ) : (
                        <>
                          <Save className="w-4 h-4" />
                          <span>
                            {!isEditMode && drafts.length > 0
                              ? `Save All Zones (${drafts.length + (formData.zoneName.trim() || coordinates.length ? 1 : 0)})`
                              : "Save Zone"}
                          </span>
                        </>
                      )}
                    </button>
                  </div>

                  <div className="relative flex-1 overflow-hidden rounded-2xl border border-slate-200 bg-slate-100 min-h-[520px] xl:min-h-0">
                    <div ref={mapRef} className="absolute inset-0 h-full w-full" />

                    {measure && !mapLoading && (
                      <div className="pointer-events-none absolute left-3 top-3 z-10 max-w-[45%] rounded-lg bg-white px-3 py-2 shadow-md">
                        <p className="truncate text-sm font-semibold text-slate-900">{formData.zoneName.trim() || "New zone"}</p>
                        <p className="mt-0.5 flex flex-wrap gap-x-3 text-xs text-slate-600">
                          <span className="inline-flex items-center gap-1" title="Area"><Shapes className="h-3.5 w-3.5" aria-label="Area" /> {measure.area}</span>
                          <span className="inline-flex items-center gap-1" title="Perimeter"><Ruler className="h-3.5 w-3.5" aria-label="Perimeter" /> {measure.perimeter}</span>
                        </p>
                      </div>
                    )}

                    {mapLoading && (
                      <div className="absolute inset-0 flex items-center justify-center rounded-2xl bg-slate-100">
                        <div className="text-center">
                          <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-blue-600 mx-auto mb-4"></div>
                          <p className="text-slate-600">Loading map...</p>
                        </div>
                      </div>
                    )}

                    {!googleMapsApiKey && !mapLoading && (
                      <div className="absolute inset-0 flex items-center justify-center rounded-2xl bg-slate-100">
                        <div className="text-center p-6">
                          <MapPin className="w-12 h-12 text-slate-400 mx-auto mb-4" />
                          <p className="text-sm text-slate-600">Google Maps API key not found</p>
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            </div>
          </div>

          {/* Action Buttons */}
          <div className="flex justify-end gap-3 mt-6">
            <button
              type="button"
              onClick={() => navigate("/admin/food/zone-setup")}
              className="px-6 py-2 border border-slate-300 text-slate-700 rounded-lg hover:bg-slate-50 transition-colors"
            >
              {saveMessage ? "Back to Zone Setup" : "Cancel"}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}
