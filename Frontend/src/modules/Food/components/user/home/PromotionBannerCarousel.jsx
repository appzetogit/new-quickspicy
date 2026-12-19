import React, { useState, useEffect, useCallback, useRef } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import api, { publicConfigGetOnce } from "@food/api";
import { resolveMediaUrl } from "../../../../../shared/utils/mediaUrl.js";

const PromotionBannerCarousel = ({ zoneId: propZoneId }) => {
  const [banners, setBanners] = useState([]);
  const [currentIndex, setCurrentIndex] = useState(0);
  const [loading, setLoading] = useState(true);
  const autoSlideIntervalRef = useRef(null);

  // Fallback to localStorage if prop is not provided
  const zoneId = propZoneId || localStorage.getItem('userZoneId');

  const fetchBanners = useCallback(async () => {
    if (!zoneId) return;
    try {
      setLoading(true);
      const response = await publicConfigGetOnce("/food/hero-banners/home-promotion/public", {
        params: { zoneId },
      });
      if (response.data?.success && response.data?.data?.banners) {
        setBanners(response.data.data.banners);
      }
    } catch (err) {
      // Error handled silently
    } finally {
      setLoading(false);
    }
  }, [zoneId]);

  useEffect(() => {
    fetchBanners();
  }, [fetchBanners]);

  const current = banners[currentIndex];
  const isVideo = current?.mediaType === "video" && Boolean(current?.videoUrl);

  const startAutoSlide = useCallback(() => {
    if (autoSlideIntervalRef.current) clearInterval(autoSlideIntervalRef.current);
    if (banners.length <= 1) return;
    // A video slide stays until the video ends (onEnded moves on), rather
    // than being cut off after 5 seconds.
    if (isVideo) return;

    autoSlideIntervalRef.current = setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      setCurrentIndex((prev) => (prev + 1) % banners.length);
    }, 5000);
  }, [banners.length, isVideo]);

  useEffect(() => {
    startAutoSlide();
    const handleVisibilityChange = () => {
      if (typeof document !== "undefined" && !document.hidden) {
        startAutoSlide();
      }
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      if (autoSlideIntervalRef.current) clearInterval(autoSlideIntervalRef.current);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [startAutoSlide]);

  const handleNext = (e) => {
    e?.stopPropagation();
    setCurrentIndex((prev) => (prev + 1) % banners.length);
    startAutoSlide();
  };

  const handlePrev = (e) => {
    e?.stopPropagation();
    setCurrentIndex((prev) => (prev - 1 + banners.length) % banners.length);
    startAutoSlide();
  };

  if (loading) {
    return (
      <div className="px-4 py-2">
        <div className="w-full h-32 sm:h-40 md:h-48 rounded-[24px] bg-gray-100 animate-pulse" />
      </div>
    );
  }

  if (!banners.length) return null;

  return (
    <div className="px-4 py-4 relative group">
      <div className="relative overflow-hidden rounded-[24px] shadow-lg aspect-[21/9] sm:aspect-[24/9] desk:aspect-[3.2/1]">
        <AnimatePresence mode="wait">
          <motion.div
            key={banners[currentIndex]?._id?.$oid || banners[currentIndex]?._id || currentIndex}
            initial={{ opacity: 0, x: 20 }}
            animate={{ opacity: 1, x: 0 }}
            exit={{ opacity: 0, x: -20 }}
            transition={{ duration: 0.5, ease: "easeInOut" }}
            className="w-full h-full"
          >
            <a 
              href={banners[currentIndex]?.ctaLink || "#"} 
              className="relative block w-full h-full"
              onClick={(e) => {
                if (!banners[currentIndex]?.ctaLink) e.preventDefault();
              }}
            >
              {isVideo ? (
                // Muted and inline, the only way a browser lets a video autoplay.
                <video
                  src={resolveMediaUrl(current.videoUrl) || undefined}
                  poster={current.imageUrl !== current.videoUrl ? resolveMediaUrl(current.imageUrl) || undefined : undefined}
                  autoPlay
                  muted
                  playsInline
                  loop={banners.length <= 1}
                  onEnded={() => setCurrentIndex((prev) => (prev + 1) % banners.length)}
                  className="w-full h-full object-cover"
                />
              ) : (
                <>
                  {/* Desktop shows the whole banner, with a soft copy of it behind. */}
                  <span
                    aria-hidden="true"
                    className="absolute inset-0 hidden scale-125 bg-cover bg-center opacity-80 blur-2xl desk:block"
                    style={{ backgroundImage: `url("${resolveMediaUrl(current?.imageUrl) || ""}")` }}
                  />
                  <img
                    src={resolveMediaUrl(current?.imageUrl) || undefined}
                    alt={current?.title || "Promotion"}
                    className="w-full h-full object-cover desk:relative desk:object-contain"
                  />
                </>
              )}
            </a>
          </motion.div>
        </AnimatePresence>

        {/* Navigation Arrows - Visible on Hover */}
        {banners.length > 1 && (
          <>
            <button
              onClick={handlePrev}
              className="absolute left-2 top-1/2 -translate-y-1/2 p-2 rounded-full bg-black/30 backdrop-blur-md text-white opacity-0 group-hover:opacity-100 focus-visible:opacity-100 transition-opacity"
            >
              <ChevronLeft className="w-5 h-5" />
            </button>
            <button
              onClick={handleNext}
              className="absolute right-2 top-1/2 -translate-y-1/2 p-2 rounded-full bg-black/30 backdrop-blur-md text-white opacity-0 group-hover:opacity-100 focus-visible:opacity-100 transition-opacity"
            >
              <ChevronRight className="w-5 h-5" />
            </button>
          </>
        )}

        {/* Indicators */}
        {banners.length > 1 && (
          <div className="absolute bottom-3 left-1/2 -translate-x-1/2 flex gap-1.5">
            {banners.map((_, idx) => (
              <div
                key={idx}
                className={`h-1.5 rounded-full transition-all duration-300 ${
                  idx === currentIndex ? "w-6 bg-white" : "w-1.5 bg-white/50"
                }`}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
};

export default PromotionBannerCarousel;
