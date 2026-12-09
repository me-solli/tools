(() => {
  const teamCrestMarkup = name => {
    const team = String(name || "").trim()
    if (/^SV Riedmoos/i.test(team)) return '<img src="https://11teamsports-heimstetten.de/media/image/category/50/md/sv-riedmoos_2.png" alt="">'
    if (/^SV Testhausen$/i.test(team)) return '<svg viewBox="0 0 80 92" role="img" aria-label="SV Testhausen Wappen"><path d="M40 3 72 12v33c0 20-13 36-32 44C21 81 8 65 8 45V12Z" fill="#315d8f" stroke="#e9f2ff" stroke-width="3"/><path d="M11 28h58" stroke="#e9f2ff" stroke-width="4"/><text x="40" y="22" text-anchor="middle" font-size="11" font-weight="900" fill="#fff">SV</text><text x="40" y="39" text-anchor="middle" font-size="7" font-weight="900" fill="#fff">TEST</text><circle cx="40" cy="61" r="13" fill="#fff"/><path d="m40 51 4 4-2 6h-5l-2-6zM28 61l6-3 5 5-3 5-6-2zM52 61l-6-3-5 5 3 5 6-2z" fill="#1b2635"/></svg>'
    if (!team) return '<img src="./img/icon-96.png" alt="">'
    const initials = team.split(/\s+/).filter(Boolean).slice(0, 2).map(part => part[0]).join("").toUpperCase()
    return `<span class="public-team-crest-placeholder" aria-label="${initials}">${initials}</span>`
  }
  document.querySelectorAll("[data-public-team-picker]").forEach(picker => {
    const select = picker.querySelector("select"), crest = picker.querySelector("[data-public-team-crest]")
    if (!select || !crest) return
    const updateCrest = () => { crest.innerHTML = teamCrestMarkup(select.value) }
    select.addEventListener("change", updateCrest)
    new MutationObserver(updateCrest).observe(select, { childList: true })
    updateCrest()
  })
  const weather = document.querySelector("[data-public-weather]")
  const routeOrder = ["index.html", "spielplan.html", "team.html", "saison.html", "index.html#ticker", "index.html#login"]
  const transitionHalfMs = window.matchMedia("(prefers-reduced-motion: reduce)").matches ? 1 : 180
  const fadeHalfMs = window.matchMedia("(prefers-reduced-motion: reduce)").matches ? 1 : 240
  const clearSwipeState = () => { delete document.documentElement.dataset.mtSwipeStage; delete document.documentElement.dataset.mtPageSwipe; delete document.documentElement.dataset.mtTransitionMode }

  const routeIndex = value => {
    const url = new URL(value, location.href)
    const path = url.pathname.split("/").filter(Boolean).pop() || "index.html"
    const route = path === "index.html" ? (url.hash === "#ticker" ? "index.html#ticker" : url.hash === "#login" ? "index.html#login" : "index.html") : path
    return routeOrder.indexOf(route)
  }

  if (document.documentElement.dataset.mtSwipeStage === "enter") {
    window.setTimeout(clearSwipeState, document.documentElement.dataset.mtTransitionMode === "fade" ? fadeHalfMs : transitionHalfMs)
  }

  document.addEventListener("click", event => {
    const link = event.target.closest?.(".app-bottom-nav a[href],.nav a[href],.desktop-start-nav a[href]")
    if (!link || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || link.target || link.hasAttribute("download")) return
    const target = new URL(link.href, location.href)
    if (target.origin !== location.origin) return
    const currentIndex = routeIndex(location.href), nextIndex = routeIndex(target.href)
    if (currentIndex < 0 || nextIndex < 0 || currentIndex === nextIndex) return
    const direction = nextIndex > currentIndex ? "left" : "right"
    try { sessionStorage.setItem("mt-page-swipe", direction) } catch {}
    try { sessionStorage.setItem("mt-page-transition-mode", "fade") } catch {}
    document.documentElement.dataset.mtPageSwipe = direction
    document.documentElement.dataset.mtTransitionMode = "fade"
    event.preventDefault()
    document.documentElement.dataset.mtSwipeStage = "exit"
    window.setTimeout(() => location.assign(target.href), fadeHalfMs)
  })

  if (weather) {
    const current = weather.querySelector("[data-weather-current]")
    const currentIcon = current.querySelector("[data-weather-icon]")
    const currentTemp = current.querySelector("[data-weather-temp]")
    const currentLabel = current.querySelector("[data-weather-label]")
    const details = weather.querySelector("[data-weather-details]")
    const weatherMap = {
      0:["☀️","Klar"],1:["🌤️","Überwiegend klar"],2:["⛅","Teilweise bewölkt"],3:["☁️","Bedeckt"],
      45:["🌫️","Nebel"],48:["🌫️","Nebel"],51:["🌦️","Leichter Nieselregen"],53:["🌦️","Nieselregen"],55:["🌧️","Starker Nieselregen"],
      56:["🌧️","Gefrierender Nieselregen"],57:["🌧️","Starker gefrierender Nieselregen"],61:["🌦️","Leichter Regen"],63:["🌧️","Regen"],65:["🌧️","Starker Regen"],
      66:["🌧️","Gefrierender Regen"],67:["🌧️","Starker gefrierender Regen"],71:["🌨️","Leichter Schneefall"],73:["🌨️","Schnee"],75:["❄️","Starker Schneefall"],77:["🌨️","Schneekörner"],
      80:["🌦️","Regenschauer"],81:["🌧️","Regenschauer"],82:["⛈️","Starke Regenschauer"],85:["🌨️","Schneeschauer"],86:["🌨️","Starke Schneeschauer"],95:["⛈️","Gewitter"],96:["⛈️","Gewitter mit Hagel"],99:["⛈️","Gewitter mit Hagel"]
    }
    const direction = degrees => ["N","NO","O","SO","S","SW","W","NW"][Math.round(Number(degrees || 0)/45)%8]

    const refreshWeather = async () => {
      try {
        const query = new URLSearchParams({latitude:"48.2648069",longitude:"11.5326338",current:"temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,wind_speed_10m,wind_direction_10m,is_day",hourly:"precipitation_probability",forecast_days:"1",timezone:"Europe/Berlin"})
        const response = await fetch(`https://api.open-meteo.com/v1/forecast?${query}`,{cache:"no-store"})
        if(!response.ok)throw new Error("weather request failed")
        const data = await response.json(), c = data.current
        if(!c)throw new Error("missing current weather")
        const stamp=String(c.time||"").slice(0,13),hourlyTimes=data.hourly?.time||[],rainValues=data.hourly?.precipitation_probability||[]
        const rainIndex=hourlyTimes.findIndex(time=>String(time).slice(0,13)===stamp)
        const rain=rainIndex>=0&&Number.isFinite(Number(rainValues[rainIndex]))?`${Math.round(Number(rainValues[rainIndex]))}% Regen`:null
        const [icon,label]=weatherMap[Number(c.weather_code)]||["🌤️","Wetterlage"]
        currentIcon.textContent=icon
        currentTemp.textContent=`${Math.round(Number(c.temperature_2m))} °C`
        currentLabel.textContent=label
        details.textContent=[`💧 ${Math.round(Number(c.relative_humidity_2m))}%`,rain,`💨 ${Math.round(Number(c.wind_speed_10m))} km/h ${direction(c.wind_direction_10m)}`,`Gefühlt ${Math.round(Number(c.apparent_temperature))} °C`].filter(Boolean).join(" · ")
        weather.dataset.weatherLoaded="true"
      } catch {
        currentIcon.textContent="☁️"
        currentTemp.textContent="– °C"
        currentLabel.textContent="Wetter nicht verfügbar"
        details.textContent="Sportplatz Riedmoos · Zum Hirschdamm 3 · 85716 Unterschleißheim"
      }
    }
    refreshWeather()
    window.setInterval(refreshWeather,10*60*1000)
  }

  if (!window.matchMedia("(max-width: 780px)").matches) return
  let startX=0,startY=0,startBlocked=false
  document.addEventListener("touchstart",event=>{
    startBlocked=Boolean(event.target.closest?.("input,textarea,select,button,a,[contenteditable=true],[data-no-swipe]"))
    if(event.touches.length!==1){startX=0;return}
    if(startBlocked){startX=0;return}
    const touch=event.touches[0]
    startX=touch.clientX
    startY=touch.clientY
  },{passive:true})
  document.addEventListener("touchend",event=>{
    if(!startX||startBlocked||!event.changedTouches.length){startX=0;startBlocked=false;return}
    const touch=event.changedTouches[0],dx=touch.clientX-startX,dy=touch.clientY-startY
    const originX=startX
    startX=0
    if(Math.abs(dx)<85||Math.abs(dy)>55||Math.abs(dx)<Math.abs(dy)*1.5||originX<24||originX>window.innerWidth-24)return
    if(event.target.closest?.("input,textarea,select,button,a,[contenteditable=true],[data-no-swipe]"))return
    const currentPath=location.pathname.split("/").filter(Boolean).pop()||"index.html"
    let index=routeOrder.indexOf(currentPath)
    if(currentPath==="index.html")index=location.hash==="#ticker"?4:location.hash==="#login"?5:0
    if(index<0)index=0
    const next=(index+(dx<0?1:routeOrder.length-1))%routeOrder.length
    const swipeDirection=dx<0?"left":"right"
    const destination=routeOrder[next]
    delete document.documentElement.dataset.mtTransitionMode
    try { sessionStorage.removeItem("mt-page-transition-mode") } catch {}
    if(currentPath==="index.html"&&destination.startsWith("index.html")&&typeof window.matchTrackerNavigate==="function"){
      document.documentElement.dataset.mtPageSwipe=swipeDirection
      const section=destination.endsWith("#ticker")?"ticker":destination.endsWith("#login")?"login":"start"
      document.documentElement.dataset.mtSwipeStage="exit"
      window.setTimeout(()=>{
        window.matchTrackerNavigate(section)
        document.documentElement.dataset.mtSwipeStage="enter"
        window.setTimeout(clearSwipeState,transitionHalfMs)
      },transitionHalfMs)
      return
    }
    try { sessionStorage.setItem("mt-page-swipe",swipeDirection) } catch {}
    document.documentElement.dataset.mtPageSwipe=swipeDirection
    document.documentElement.dataset.mtSwipeStage="exit"
    window.setTimeout(()=>{location.href=destination},transitionHalfMs)
  },{passive:true})
})()
