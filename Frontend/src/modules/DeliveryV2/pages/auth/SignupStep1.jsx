import { useState, useEffect, useRef } from "react"
import { useNavigate } from "react-router-dom"
import { ArrowLeft } from "lucide-react"
import { toast } from "sonner"
import { deliveryAPI } from "@food/api"
import useDeliveryBackNavigation from "../../hooks/useDeliveryBackNavigation"
import {
  SIGNUP_DETAILS_PATH,
  SIGNUP_DOCUMENTS_PATH,
  clearSignupProgress,
  persistSignupProgress,
  restoreSignupSession,
} from "../../utils/signupPersistence"
const debugError = (...args) => {}

const VEHICLE_TYPES = ["bike", "scooter", "bicycle", "car"]

// Same rules as the server (delivery.validator.js): MH12AB1234 or BH series 22BH1234AB.
const VEHICLE_NUMBER_REGEX = /^(?:[A-Z]{2}\d{1,2}[A-Z]{0,3}\d{4}|\d{2}BH\d{4}[A-Z]{1,2})$/
// State code + RTO code + year + number, e.g. MH1220110012345 (no spaces/hyphens).
const DRIVING_LICENSE_REGEX = /^[A-Z]{2}[0-9]{2}[0-9A-Z]{6,12}$/
const PAN_REGEX = /^[A-Z]{5}[0-9]{4}[A-Z]$/
// UIDAI never issues an Aadhaar starting with 0 or 1.
const AADHAAR_REGEX = /^[2-9][0-9]{11}$/
const PHONE_REGEX = /^[6-9][0-9]{9}$/
const NAME_REGEX = /^[A-Za-z][A-Za-z\s.]*[A-Za-z]$/
const LOCATION_REGEX = /^[A-Za-z][A-Za-z\s.-]*[A-Za-z.]$/
const VEHICLE_NAME_REGEX = /^[A-Za-z0-9][A-Za-z0-9\s.\-]*$/
const EMAIL_REGEX = /^[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9\-]+(?:\.[a-zA-Z0-9\-]+)*\.[a-zA-Z]{2,10}$/

// QA #210: every field says its own text and background colour, so what is
// typed stays readable in the Android WebView (dark system theme / force-dark
// left typed text the same colour as the field).
const FIELD_BASE =
  "w-full px-4 py-3 border rounded-lg bg-white text-gray-900 placeholder:text-gray-400 caret-gray-900 focus:outline-none focus:ring-2 focus:ring-green-500"
const fieldClass = (hasError, extra = "") =>
  `${FIELD_BASE} ${hasError ? "border-red-500" : "border-gray-300"} ${extra}`.trim()
// Inline style beats any inherited colour, including WebView autofill styling.
const FIELD_STYLE = { color: "#111827", WebkitTextFillColor: "#111827", backgroundColor: "#ffffff", colorScheme: "light" }

const FIELD_ORDER = [
  "phone",
  "name",
  "email",
  "address",
  "city",
  "state",
  "vehicleType",
  "vehicleName",
  "vehicleNumber",
  "drivingLicenseNumber",
  "panNumber",
  "aadharNumber",
]

const isValidEmailValue = (value) => {
  const normalizedValue = value.trim()
  if (normalizedValue.length > 100) return false
  if (!EMAIL_REGEX.test(normalizedValue) || normalizedValue.includes("..")) return false

  const [, domain = ""] = normalizedValue.split("@")
  const normalizedDomain = domain.toLowerCase()
  if (normalizedDomain.startsWith("gmail.") && normalizedDomain !== "gmail.com") return false

  // Repeated domain parts (e.g. .com.com)
  const segments = normalizedDomain.split(".")
  if (segments.length >= 2 && segments[segments.length - 1] === segments[segments.length - 2]) {
    return false
  }
  return true
}

/** One field's error message, or "" when it is valid. */
export const validateSignupField = (name, rawValue, all = {}) => {
  const value = String(rawValue ?? "")
  const trimmed = value.trim()

  switch (name) {
    case "phone": {
      const digits = value.replace(/\D/g, "").slice(-10)
      if (!digits) return "Mobile number is missing. Please log in again with OTP."
      if (!PHONE_REGEX.test(digits)) return "Enter a valid 10-digit mobile number starting with 6, 7, 8 or 9"
      return ""
    }
    case "name":
      if (!trimmed) return "Full name is required"
      if (trimmed.length < 3) return "Name must be at least 3 characters"
      if (trimmed.length > 50) return "Name must be at most 50 characters"
      if (!NAME_REGEX.test(trimmed)) return "Name can contain letters and spaces only"
      return ""
    case "email":
      if (!trimmed) return ""
      if (!isValidEmailValue(trimmed)) return "Enter a valid email address, e.g. name@gmail.com"
      return ""
    case "address":
      if (!trimmed) return "Address is required"
      if (trimmed.length < 10) return "Enter your full address (at least 10 characters)"
      if (trimmed.length > 200) return "Address must be at most 200 characters"
      if (!/[A-Za-z]/.test(trimmed)) return "Address must contain letters"
      return ""
    case "city":
    case "state": {
      const label = name === "city" ? "City" : "State"
      if (!trimmed) return `${label} is required`
      if (trimmed.length < 2) return `${label} must be at least 2 characters`
      if (trimmed.length > 50) return `${label} must be at most 50 characters`
      if (!LOCATION_REGEX.test(trimmed)) return `${label} can contain letters only`
      return ""
    }
    case "vehicleType":
      if (!VEHICLE_TYPES.includes(value)) return "Select your vehicle type"
      return ""
    case "vehicleName":
      if (!trimmed) return ""
      if (trimmed.length > 40) return "Vehicle name must be at most 40 characters"
      if (!VEHICLE_NAME_REGEX.test(trimmed)) return "Vehicle name can contain letters, numbers and spaces only"
      return ""
    case "vehicleNumber":
      if (!trimmed) return "Vehicle number is required"
      if (!VEHICLE_NUMBER_REGEX.test(trimmed)) return "Enter a valid vehicle number, e.g. MH12AB1234 or 22BH1234AB"
      return ""
    case "drivingLicenseNumber":
      if (!trimmed) return "Driving license number is required"
      if (!DRIVING_LICENSE_REGEX.test(trimmed)) return "Enter a valid driving license number, e.g. MH1220110012345"
      return ""
    case "panNumber":
      if (!trimmed) return "PAN number is required"
      if (trimmed.length !== 10) return "PAN must be exactly 10 characters"
      if (!PAN_REGEX.test(trimmed)) return "Enter a valid PAN, e.g. ABCDE1234F (5 letters, 4 digits, 1 letter)"
      return ""
    case "aadharNumber": {
      const digits = value.replace(/\s/g, "")
      if (!digits) return "Aadhaar number is required"
      if (!/^\d{12}$/.test(digits)) return "Aadhaar number must be exactly 12 digits"
      if (!AADHAAR_REGEX.test(digits)) return "Aadhaar number cannot start with 0 or 1"
      return ""
    }
    default:
      return ""
  }
}

export default function SignupStep1() {
  const navigate = useNavigate()
  const goBack = useDeliveryBackNavigation()
  const fieldRefs = useRef({})
  const [formData, setFormData] = useState(() => {
    // After a WebView restart sessionStorage is empty; take the saved copy.
    restoreSignupSession()
    const saved = sessionStorage.getItem("deliverySignupDetails")
    const base = {
      name: "",
      phone: "",
      countryCode: "+91",
      ref: "",
      email: "",
      address: "",
      city: "",
      state: "",
      vehicleType: "bike",
      vehicleName: "",
      vehicleNumber: "",
      drivingLicenseNumber: "",
      panNumber: "",
      aadharNumber: "",
      registrationToken: "",
    }
    if (saved) {
      try {
        return { ...base, ...JSON.parse(saved) }
      } catch (e) {
        debugError("Error parsing saved details:", e)
      }
    }
    return base
  })
  const [errors, setErrors] = useState({})
  const [touched, setTouched] = useState({})
  const [isSubmitting, setIsSubmitting] = useState(false)

  const sanitizeLocationValue = (value) =>
    value.replace(/[^A-Za-z\s.-]/g, "").replace(/\s{2,}/g, " ")

  const sanitizeNameValue = (value) =>
    value.replace(/[^A-Za-z\s.]/g, "").replace(/\s{2,}/g, " ")

  const sanitizeEmailValue = (value) =>
    value.replace(/\s/g, "").toLowerCase()

  // Save on every change: sessionStorage for this visit, localStorage so a
  // WebView restart (QA #211) can resume here.
  useEffect(() => {
    sessionStorage.setItem("deliverySignupDetails", JSON.stringify(formData))
    persistSignupProgress({ path: SIGNUP_DETAILS_PATH, details: formData })
  }, [formData])

  const handleChange = (e) => {
    const { name, value } = e.target
    let updatedValue = value

    if (name === "name") updatedValue = sanitizeNameValue(value).slice(0, 50)
    if (name === "vehicleNumber") updatedValue = value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 11)
    if (name === "drivingLicenseNumber") updatedValue = value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 16)
    if (name === "panNumber") updatedValue = value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 10)
    if (name === "aadharNumber") updatedValue = value.replace(/\D/g, "").slice(0, 12)
    if (name === "city" || name === "state") updatedValue = sanitizeLocationValue(value).slice(0, 50)
    if (name === "email") updatedValue = sanitizeEmailValue(value).slice(0, 100)
    if (name === "address") updatedValue = value.slice(0, 200)
    if (name === "vehicleName") updatedValue = value.slice(0, 40)

    setFormData((prev) => ({ ...prev, [name]: updatedValue }))
    // Once a field has been left, keep its message in step with what is typed.
    if (touched[name] || errors[name]) {
      setErrors((prev) => ({ ...prev, [name]: validateSignupField(name, updatedValue) }))
    }
  }

  const handleBlur = (e) => {
    const { name, value } = e.target
    setTouched((prev) => ({ ...prev, [name]: true }))
    setErrors((prev) => ({ ...prev, [name]: validateSignupField(name, value) }))
  }

  const validate = () => {
    const newErrors = {}
    for (const field of FIELD_ORDER) {
      const message = validateSignupField(field, formData[field], formData)
      if (message) newErrors[field] = message
    }
    setErrors(newErrors)
    setTouched(Object.fromEntries(FIELD_ORDER.map((f) => [f, true])))
    return newErrors
  }

  const focusFirstError = (newErrors) => {
    const first = FIELD_ORDER.find((field) => newErrors[field])
    const node = first ? fieldRefs.current[first] : null
    if (node) {
      node.scrollIntoView({ behavior: "smooth", block: "center" })
      if (typeof node.focus === "function") node.focus({ preventScroll: true })
    }
  }

  const handleSubmit = async (e) => {
    e.preventDefault()

    const newErrors = validate()
    const errorCount = Object.keys(newErrors).length
    if (errorCount) {
      const firstField = FIELD_ORDER.find((field) => newErrors[field])
      toast.error(errorCount === 1 ? newErrors[firstField] : `Please fix ${errorCount} fields marked in red`)
      focusFirstError(newErrors)
      return
    }

    setIsSubmitting(true)

    try {
      // Check vehicle availability before proceeding
      const vCheck = await deliveryAPI.checkVehicleAvailability(formData.vehicleNumber.trim())
      if (vCheck?.data?.success && !vCheck.data.isAvailable) {
        const message = "This vehicle is already registered with another partner"
        setErrors((prev) => ({ ...prev, vehicleNumber: message }))
        toast.error("Vehicle already registered")
        focusFirstError({ vehicleNumber: message })
        setIsSubmitting(false)
        return
      }

      const details = {
        name: formData.name.trim().replace(/\s{2,}/g, " "),
        phone: String(formData.phone || "").replace(/\D/g, "").slice(-10),
        countryCode: formData.countryCode || "+91",
        ref: String(formData.ref || "").trim() || "",
        email: formData.email?.trim() || "",
        address: formData.address.trim(),
        city: formData.city.trim(),
        state: formData.state.trim(),
        vehicleType: formData.vehicleType || "bike",
        vehicleName: formData.vehicleName?.trim() || "",
        vehicleNumber: formData.vehicleNumber.trim(),
        drivingLicenseNumber: formData.drivingLicenseNumber.trim().toUpperCase(),
        panNumber: formData.panNumber.trim().toUpperCase(),
        aadharNumber: formData.aadharNumber.replace(/\s/g, ""),
        registrationToken: formData.registrationToken || "",
      }
      sessionStorage.setItem("deliverySignupDetails", JSON.stringify(details))
      persistSignupProgress({ path: SIGNUP_DOCUMENTS_PATH, details })
      toast.success("Details saved")
      navigate(SIGNUP_DOCUMENTS_PATH)
    } catch (error) {
      debugError("Error saving details:", error)
      toast.error("Failed to save. Please try again.")
    } finally {
      setIsSubmitting(false)
    }
  }

  const handleBack = () => {
    // Leaving the first step abandons the registration: stop resuming it.
    clearSignupProgress()
    goBack()
  }

  const bindRef = (name) => (node) => {
    fieldRefs.current[name] = node
  }

  const ErrorText = ({ name }) =>
    errors[name] ? (
      <p id={`${name}-error`} className="text-red-500 text-sm mt-1" role="alert">
        {errors[name]}
      </p>
    ) : null

  const phoneDigits = String(formData.phone || "").replace(/\D/g, "").slice(-10)

  return (
    <div className="min-h-screen bg-gray-100 text-gray-900" style={{ colorScheme: "light" }}>
      {/* Header */}
      <div className="bg-white px-4 py-3 flex items-center gap-4 border-b border-gray-200">
        <button
          type="button"
          onClick={handleBack}
          className="p-2 hover:bg-gray-100 rounded-full transition-colors"
          aria-label="Go back"
        >
          <ArrowLeft className="w-5 h-5" />
        </button>
        <h1 className="text-lg font-medium">Complete Your Profile</h1>
      </div>

      {/* Content */}
      <div className="px-4 py-6">
        <div className="mb-6">
          <h2 className="text-xl font-bold text-gray-900 mb-2">Basic Details</h2>
          <p className="text-sm text-gray-600">Please provide your information to continue. Fields marked * are required.</p>
        </div>

        <form onSubmit={handleSubmit} noValidate className="space-y-4">
          {/* Mobile number (verified by OTP; not editable here) */}
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">
              Mobile Number <span className="text-red-500">*</span>
            </label>
            <input
              ref={bindRef("phone")}
              type="tel"
              name="phone"
              value={phoneDigits ? `+91 ${phoneDigits}` : ""}
              readOnly
              className={fieldClass(Boolean(errors.phone), "bg-gray-50")}
              style={{ ...FIELD_STYLE, backgroundColor: "#f9fafb" }}
              placeholder="Verified mobile number"
            />
            <ErrorText name="phone" />
          </div>

          {/* Name */}
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">
              Full Name <span className="text-red-500">*</span>
            </label>
            <input
              ref={bindRef("name")}
              type="text"
              name="name"
              value={formData.name}
              onChange={handleChange}
              onBlur={handleBlur}
              inputMode="text"
              autoComplete="name"
              maxLength={50}
              aria-invalid={Boolean(errors.name)}
              className={fieldClass(Boolean(errors.name))}
              style={FIELD_STYLE}
              placeholder="Enter your full name"
            />
            <ErrorText name="name" />
          </div>

          {/* Email */}
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">
              Email (Optional)
            </label>
            <input
              ref={bindRef("email")}
              type="email"
              name="email"
              value={formData.email}
              onChange={handleChange}
              onBlur={handleBlur}
              autoCapitalize="none"
              autoCorrect="off"
              autoComplete="email"
              inputMode="email"
              maxLength={100}
              aria-invalid={Boolean(errors.email)}
              className={fieldClass(Boolean(errors.email))}
              style={FIELD_STYLE}
              placeholder="Enter your email"
            />
            <ErrorText name="email" />
          </div>

          {/* Address */}
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">
              Address <span className="text-red-500">*</span>
            </label>
            <textarea
              ref={bindRef("address")}
              name="address"
              value={formData.address}
              onChange={handleChange}
              onBlur={handleBlur}
              rows={3}
              maxLength={200}
              aria-invalid={Boolean(errors.address)}
              className={fieldClass(Boolean(errors.address))}
              style={FIELD_STYLE}
              placeholder="House no., street, area"
            />
            <ErrorText name="address" />
          </div>

          {/* City and State */}
          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">
                City <span className="text-red-500">*</span>
              </label>
              <input
                ref={bindRef("city")}
                type="text"
                name="city"
                value={formData.city}
                onChange={handleChange}
                onBlur={handleBlur}
                maxLength={50}
                aria-invalid={Boolean(errors.city)}
                className={fieldClass(Boolean(errors.city))}
                style={FIELD_STYLE}
                placeholder="City"
              />
              <ErrorText name="city" />
            </div>
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">
                State <span className="text-red-500">*</span>
              </label>
              <input
                ref={bindRef("state")}
                type="text"
                name="state"
                value={formData.state}
                onChange={handleChange}
                onBlur={handleBlur}
                maxLength={50}
                aria-invalid={Boolean(errors.state)}
                className={fieldClass(Boolean(errors.state))}
                style={FIELD_STYLE}
                placeholder="State"
              />
              <ErrorText name="state" />
            </div>
          </div>

          {/* Vehicle Type */}
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">
              Vehicle Type <span className="text-red-500">*</span>
            </label>
            <select
              ref={bindRef("vehicleType")}
              name="vehicleType"
              value={formData.vehicleType}
              onChange={handleChange}
              onBlur={handleBlur}
              aria-invalid={Boolean(errors.vehicleType)}
              className={fieldClass(Boolean(errors.vehicleType))}
              style={FIELD_STYLE}
            >
              <option value="bike">Bike</option>
              <option value="scooter">Scooter</option>
              <option value="bicycle">Bicycle</option>
              <option value="car">Car</option>
            </select>
            <ErrorText name="vehicleType" />
          </div>

          {/* Vehicle Name */}
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">
              Vehicle Name/Model (Optional)
            </label>
            <input
              ref={bindRef("vehicleName")}
              type="text"
              name="vehicleName"
              value={formData.vehicleName}
              onChange={handleChange}
              onBlur={handleBlur}
              maxLength={40}
              aria-invalid={Boolean(errors.vehicleName)}
              className={fieldClass(Boolean(errors.vehicleName))}
              style={FIELD_STYLE}
              placeholder="e.g., Honda Activa"
            />
            <ErrorText name="vehicleName" />
          </div>

          {/* Vehicle Number */}
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">
              Vehicle Number <span className="text-red-500">*</span>
            </label>
            <input
              ref={bindRef("vehicleNumber")}
              type="text"
              name="vehicleNumber"
              value={formData.vehicleNumber}
              onChange={handleChange}
              onBlur={handleBlur}
              maxLength={11}
              autoCapitalize="characters"
              autoCorrect="off"
              spellCheck={false}
              aria-invalid={Boolean(errors.vehicleNumber)}
              className={fieldClass(Boolean(errors.vehicleNumber), "uppercase")}
              style={FIELD_STYLE}
              placeholder="e.g., MH12AB1234"
            />
            <ErrorText name="vehicleNumber" />
          </div>

          {/* KYC: Driving License Number */}
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">
              Driving License Number <span className="text-red-500">*</span>
            </label>
            <input
              ref={bindRef("drivingLicenseNumber")}
              type="text"
              name="drivingLicenseNumber"
              value={formData.drivingLicenseNumber}
              onChange={handleChange}
              onBlur={handleBlur}
              maxLength={16}
              autoCapitalize="characters"
              autoCorrect="off"
              spellCheck={false}
              aria-invalid={Boolean(errors.drivingLicenseNumber)}
              className={fieldClass(Boolean(errors.drivingLicenseNumber), "uppercase")}
              style={FIELD_STYLE}
              placeholder="e.g., MH1220110012345"
            />
            <ErrorText name="drivingLicenseNumber" />
          </div>

          {/* KYC: PAN Number */}
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">
              PAN Number <span className="text-red-500">*</span>
            </label>
            <input
              ref={bindRef("panNumber")}
              type="text"
              name="panNumber"
              value={formData.panNumber}
              onChange={handleChange}
              onBlur={handleBlur}
              maxLength={10}
              autoCapitalize="characters"
              autoCorrect="off"
              spellCheck={false}
              aria-invalid={Boolean(errors.panNumber)}
              className={fieldClass(Boolean(errors.panNumber), "uppercase")}
              style={FIELD_STYLE}
              placeholder="ABCDE1234F"
            />
            <ErrorText name="panNumber" />
          </div>

          {/* KYC: Aadhaar Number */}
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">
              Aadhaar Number <span className="text-red-500">*</span>
            </label>
            <input
              ref={bindRef("aadharNumber")}
              type="text"
              name="aadharNumber"
              value={formData.aadharNumber}
              onChange={handleChange}
              onBlur={handleBlur}
              maxLength={12}
              inputMode="numeric"
              autoComplete="off"
              aria-invalid={Boolean(errors.aadharNumber)}
              className={fieldClass(Boolean(errors.aadharNumber))}
              style={FIELD_STYLE}
              placeholder="12-digit Aadhaar number"
            />
            <ErrorText name="aadharNumber" />
          </div>

          {/* Submit Button */}
          <button
            type="submit"
            disabled={isSubmitting}
            className={`w-full py-4 rounded-lg font-bold text-white text-base transition-colors mt-6 ${isSubmitting
              ? "bg-gray-400 cursor-not-allowed"
              : "bg-[#00B761] hover:bg-[#00A055]"
              }`}
          >
            {isSubmitting ? "Saving..." : "Continue"}
          </button>
        </form>
      </div>
    </div>
  )
}
