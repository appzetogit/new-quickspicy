// Sent in place of an old website screen when a page that was already open asks
// for one: an old app that was only minimised never reopens the address, so it
// kept running the old website. One try a minute, in case a network still gets
// the old website itself from somewhere else.
try {
  const last = Number(sessionStorage.getItem('moved')) || 0
  if (!location.pathname.startsWith('/admin') && Date.now() - last > 60000) {
    sessionStorage.setItem('moved', String(Date.now()))
    location.reload()
  }
} catch { location.reload() }
