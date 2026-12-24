import { useEffect, useState } from "react"
import { Camera, X } from "lucide-react"
import { toast } from "sonner"
import { adminAPI } from "@food/api"

/** Opens a rider's going-online photo. Loaded on click: it has no public link. */
export default function DutyPhotoButton({ photo }) {
  const [src, setSrc] = useState("")
  const [loading, setLoading] = useState(false)

  useEffect(() => () => {
    if (src) URL.revokeObjectURL(src)
  }, [src])

  if (!photo) return <span className="text-slate-400">—</span>

  const takenAt = new Date(photo.takenAt).toLocaleString("en-IN", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" })
  const open = async () => {
    setLoading(true)
    try {
      const res = await adminAPI.getRiderDutyPhoto(photo.id)
      setSrc(URL.createObjectURL(res.data))
    } catch {
      toast.error("Could not open the photo")
    } finally {
      setLoading(false)
    }
  }

  return (
    <>
      <button type="button" onClick={open} disabled={loading} className="inline-flex items-center gap-1.5 text-sm font-medium text-blue-600 disabled:opacity-60">
        <Camera className="h-4 w-4" />
        {loading ? "Opening..." : "View"}
      </button>
      {src && (
        <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/70 p-4" role="dialog" aria-modal="true" aria-label="Rider photo" onClick={() => setSrc("")}>
          <div className="relative rounded-xl bg-white p-3" onClick={(e) => e.stopPropagation()}>
            <button type="button" aria-label="Close" onClick={() => setSrc("")} className="absolute right-2 top-2 rounded-full bg-white p-1 shadow">
              <X className="h-4 w-4" />
            </button>
            <img src={src} alt="Rider when going online" className="max-h-[75vh] max-w-full rounded-lg" />
            <p className="mt-2 text-center text-sm text-slate-600">Taken {takenAt}</p>
          </div>
        </div>
      )}
    </>
  )
}
