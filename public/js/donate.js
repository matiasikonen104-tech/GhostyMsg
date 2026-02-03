/* js/donate.js */
document.addEventListener('DOMContentLoaded', () => {
  const copyButtons = document.querySelectorAll('.copy-btn');

  copyButtons.forEach(btn => {
    btn.addEventListener('click', async () => {
      const container = btn.closest('.address-box');
      const addressText = container.querySelector('.address-text').innerText;

      try {
        await navigator.clipboard.writeText(addressText);
        
        // Switch to Checkmark
        const originalIcon = btn.innerHTML;
        btn.innerHTML = `
          <svg viewBox="0 0 24 24" fill="none" stroke="#4ade80" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <polyline points="20 6 9 17 4 12"></polyline>
          </svg>
        `;
        
        setTimeout(() => { btn.innerHTML = originalIcon; }, 2000);
      } catch (err) {
        console.error('Failed to copy!', err);
      }
    });
  });
});