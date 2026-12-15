import { ExternalLink, ImageOff, Loader2, RefreshCw, Search, Upload, X } from "lucide-react"
import { resolveMediaUrl } from "@/shared/utils/mediaUrl"

/** One dish's photo: what was found, where it is from, and the ways to change it. */
export default function DishPhoto({ item, canSearch, busy, onFind, onUpload, onChange }) {
  const { photo, photoState, photoNote } = item
  const shown = photo?.url || item.sheetImageUrl || item.existingImage
  const link = "inline-flex items-center gap-1 text-[11px] text-violet-700 hover:underline disabled:opacity-50"
  return (
    <div className="w-36 space-y-1">
      <div className={`relative flex h-20 w-28 items-center justify-center overflow-hidden rounded-md border bg-slate-50 text-slate-400 ${photo?.needsLicenceCheck ? "border-amber-400" : "border-slate-200"}`}>
        {photoState === "searching" ? (
          <Loader2 className="h-5 w-5 animate-spin" aria-label="Looking for a photo" />
        ) : shown ? (
          <img src={resolveMediaUrl(shown)} alt={item.name} className={`h-full w-full object-cover ${photo?.needsLicenceCheck ? "opacity-60" : ""}`} />
        ) : (
          <ImageOff className="h-5 w-5" aria-label="No photo" />
        )}
        {photo && (
          <button type="button" onClick={() => onChange({ photo: null, photoNote: "" })} className="absolute right-1 top-1 rounded-full bg-white/90 p-0.5 text-slate-700 shadow" aria-label={`Remove the photo of ${item.name}`}>
            <X className="h-3 w-3" />
          </button>
        )}
      </div>
      {!photo && item.sheetImageUrl && (
        <p className="text-[11px] text-slate-400">
          From the sheet{" "}
          <button type="button" onClick={() => onChange({ sheetImageUrl: "" })} className="underline">remove</button>
        </p>
      )}
      {!photo && !item.sheetImageUrl && item.existingImage && <p className="text-[11px] text-slate-400">Its current photo stays</p>}
      {photo && photo.source !== "upload" && (
        <a href={photo.pageUrl} target="_blank" rel="noopener noreferrer" className="flex items-center gap-1 text-[11px] text-slate-500 hover:underline" title={photo.licence}>
          <ExternalLink className="h-3 w-3 shrink-0" />
          <span className="truncate">{photo.source === "pexels" ? `${photo.credit || "Photo"} on Pexels` : photo.credit || "Source"}</span>
        </a>
      )}
      {photo?.needsLicenceCheck && (
        <div className="space-y-1">
          <p className="text-[11px] text-amber-700">From Google. Open the source and check it may be used for business.</p>
          <button type="button" onClick={() => onChange({ photo: { ...photo, needsLicenceCheck: false } })} className="rounded bg-amber-500 px-2 py-0.5 text-[11px] font-medium text-white hover:bg-amber-600">
            Checked, use it
          </button>
        </div>
      )}
      {photoNote && !photo && <p className="text-[11px] text-slate-500">{photoNote}</p>}
      <div className="flex flex-wrap gap-x-2">
        {canSearch && photoState !== "searching" && (
          <button type="button" onClick={onFind} disabled={busy} className={link}>
            {photo ? <RefreshCw className="h-3 w-3" /> : <Search className="h-3 w-3" />} {photo ? "Another" : "Find"}
          </button>
        )}
        <label className={`${link} cursor-pointer`}>
          <Upload className="h-3 w-3" /> Upload
          <input type="file" accept="image/*" className="hidden" aria-label={`Upload a photo of ${item.name}`} onChange={(e) => { onUpload(e.target.files?.[0]); e.target.value = "" }} />
        </label>
      </div>
    </div>
  )
}
