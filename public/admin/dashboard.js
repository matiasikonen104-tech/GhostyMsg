/* dashboard.js - Anonymous Admin Controls */

// 1. CLOCK
function updateClock() {
    const now = new Date();
    document.getElementById('utc-clock').innerText = now.toISOString().split('.')[0] + " UTC";
}
setInterval(updateClock, 1000);
updateClock();

// 2. SIMULATE ANONYMOUS STATS
function fluctuate(id, base, variance) {
    const el = document.getElementById(id);
    let current = parseInt(el.innerText) || base;
    let change = Math.floor(Math.random() * variance * 2) - variance;
    let val = current + change;
    if(val < base - variance) val = base;
    el.innerText = val;
}

// Update stats every 2 seconds
setInterval(() => {
    fluctuate('sockets-count', 42, 5); // Active users
    document.getElementById('ram-count').innerText = (12 + Math.floor(Math.random() * 3)) + "%";
    
    // Simulate dropped packets occasionally increasing
    if(Math.random() > 0.8) {
        let dropped = document.getElementById('dropped-count');
        dropped.innerText = parseInt(dropped.innerText) + 1;
        dropped.style.color = "#ff3333"; // Flash red briefly
        setTimeout(() => dropped.style.color = "", 500);
    }
}, 2000);


// 3. DEFENSE CONTROL (SLIDER)
const slider = document.getElementById('pow-slider');
const valDisplay = document.getElementById('pow-value');
const descDisplay = document.getElementById('pow-desc');

const defenseLevels = {
    1: "Level 1: No delay. Standard entry.",
    2: "Level 2: Light math puzzle. Filters basic scripts.",
    3: "Level 3: Moderate load. 500ms delay for users.",
    4: "Level 4: High security. 2s delay. Blocks all bots.",
    5: "Level 5: LOCKDOWN. Extreme math. Only desktops likely to pass."
};

slider.addEventListener('input', (e) => {
    const level = e.target.value;
    valDisplay.innerText = level;
    descDisplay.innerText = defenseLevels[level];
    
    // Visual feedback for high levels
    if(level >= 4) {
        valDisplay.style.color = "#ff3333";
    } else {
        valDisplay.style.color = "#33ff00";
    }
});


// 4. PANIC BUTTON
function triggerPanic() {
    const btn = document.querySelector('.panic-btn');
    const originalText = btn.innerHTML;
    
    if(confirm("CONFIRM PURGE: This will drop all active connections and clear RAM.")) {
        btn.innerHTML = "PURGING SYSTEM...";
        btn.style.borderColor = "#ff3333";
        btn.style.color = "#ff3333";
        
        // Simulate the purge
        setTimeout(() => {
            document.getElementById('sockets-count').innerText = "0";
            document.getElementById('ram-count').innerText = "1%";
            document.getElementById('dropped-count').innerText = "0";
            
            btn.innerHTML = "SYSTEM PURGED";
            
            setTimeout(() => {
                btn.innerHTML = originalText;
                btn.style.borderColor = "";
                btn.style.color = "";
            }, 2000);
        }, 1500);
    }
}


// 5. TRAFFIC ENTROPY GRAPH (Canvas)
const canvas = document.getElementById('trafficCanvas');
const ctx = canvas.getContext('2d');

function resizeCanvas() {
    // Set resolution to actual display size for sharpness
    const rect = canvas.getBoundingClientRect();
    canvas.width = rect.width;
    canvas.height = rect.height;
}
window.addEventListener('resize', resizeCanvas);
resizeCanvas(); // Init

let trafficData = new Array(100).fill(0);

function drawGraph() {
    // Shift data
    trafficData.shift();
    // Generate "Noise" (Simulating encrypted traffic volume)
    // No specific user data, just "volume"
    trafficData.push(Math.random() * 50 + 20);

    ctx.clearRect(0, 0, canvas.width, canvas.height);
    
    // Draw
    ctx.beginPath();
    const slice = canvas.width / trafficData.length;
    
    ctx.moveTo(0, canvas.height);
    
    for(let i=0; i<trafficData.length; i++) {
        const x = i * slice;
        const y = canvas.height - (trafficData[i] / 100 * canvas.height);
        
        // Make it look like a digital signal (squared steps)
        ctx.lineTo(x, y); 
        ctx.lineTo(x + slice, y);
    }
    
    ctx.lineTo(canvas.width, canvas.height);
    
    ctx.fillStyle = "rgba(51, 255, 0, 0.1)"; // Matrix green tint
    ctx.fill();
    
    ctx.strokeStyle = "#262626";
    ctx.stroke();
    
    requestAnimationFrame(drawGraph);
}
drawGraph();

// Bind UI events (CSP-safe: no inline handlers)
(() => {
  const btn = document.getElementById("panicBtn");
  if (btn) btn.addEventListener("click", triggerPanic);
})();
