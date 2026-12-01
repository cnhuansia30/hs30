/* Only non-secret connection settings enter the browser. */
window.USB_ADMIN_READY=fetch('/local/session',{headers:{'X-USB-Client':'1'},cache:'no-store'}).then(function(r){if(!r.ok)throw new Error('USB server unavailable');return r.json();});
document.getElementById('portableRetry').addEventListener('click',function(){location.reload();});
