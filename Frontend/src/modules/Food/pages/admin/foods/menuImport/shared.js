/** Small pieces shared by the bulk menu upload screens. */

export const FOOD_TYPES = ["Veg", "Egg", "Non-Veg"]

/** Shrinks a photo to 2000 px JPEG before upload: faster, and cheaper to read. */
export const shrinkPhoto = (file) =>
  new Promise((resolve) => {
    if (!/^image\/(jpeg|jpg|png|webp)$/i.test(file.type)) return resolve(file)
    const url = URL.createObjectURL(file)
    const img = new Image()
    img.onload = () => {
      const scale = Math.min(1, 2000 / Math.max(img.width, img.height))
      if (scale === 1 && file.size < 2.5 * 1024 * 1024) {
        URL.revokeObjectURL(url)
        return resolve(file)
      }
      const canvas = document.createElement("canvas")
      canvas.width = Math.round(img.width * scale)
      canvas.height = Math.round(img.height * scale)
      const ctx = canvas.getContext("2d")
      ctx.fillStyle = "#fff"
      ctx.fillRect(0, 0, canvas.width, canvas.height)
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
      canvas.toBlob(
        (blob) => {
          URL.revokeObjectURL(url)
          resolve(blob ? new File([blob], file.name.replace(/\.\w+$/, "") + ".jpg", { type: "image/jpeg" }) : file)
        },
        "image/jpeg",
        0.85,
      )
    }
    img.onerror = () => {
      URL.revokeObjectURL(url)
      resolve(file)
    }
    img.src = url
  })

export const errorText = (error, fallback) =>
  error?.response?.data?.message || (error?.code === "ECONNABORTED" ? "Reading took too long. Try fewer photos." : fallback)

/** The photo that will be saved: a Google one counts only once its licence was checked. */
export const photoToSave = (it) => (it.photo && !it.photo.needsLicenceCheck ? it.photo : null)

export const plural = (n, word) => `${n} ${word}${n === 1 ? "" : word === "dish" ? "es" : "s"}`

export const input = "w-full rounded-md border border-slate-300 px-2 py-1.5 text-sm focus:border-violet-500 focus:outline-none"
