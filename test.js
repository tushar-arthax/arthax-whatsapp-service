const puppeteer = require('puppeteer-core');

(async () => {
    console.log('Launching Chrome...');
    const browser = await puppeteer.launch({
        headless: false,   // ← show the browser window so you can see what happens
        executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        args: ['--no-sandbox', '--disable-setuid-sandbox'],
        timeout: 0,
    });

    const page = await browser.newPage();
    console.log('Navigating to web.whatsapp.com...');
    
    page.on('framenavigated', (frame) => {
        if (frame === page.mainFrame()) {
            console.log('Navigation to:', frame.url());
        }
    });

    await page.goto('https://web.whatsapp.com', {
        waitUntil: 'domcontentloaded',
        timeout: 60000,
    });

    console.log('Page loaded. URL:', page.url());
    console.log('Waiting 15s — watch what the browser does...');
    await new Promise(r => setTimeout(r, 15000));
    
    console.log('Final URL:', page.url());
    await browser.close();
})();