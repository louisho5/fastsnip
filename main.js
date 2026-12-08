const { app, BrowserWindow, ipcMain, desktopCapturer, screen, clipboard, Tray, Menu, nativeImage, globalShortcut } = require('electron');
const { exec } = require('child_process');
const path = require('path');

let mainWindow;
let captureWindow;
let captureDisplay = null; // Display being captured (the one under the cursor)
let captureImage = null; // Screenshot of that display, taken before the overlay opens
let tray = null;
let currentLanguage = 'auto'; // Default language setting
let isCapturing = false; // Flag to prevent multiple captures
let autoCopyEnabled = true; // Default auto-copy setting
let options = {
    width: 340,
    height: 265,
    title: "FastSnip",
    resizable: true,
    frame: false, // Remove default frame for custom titlebar
    titleBarStyle: 'hidden',
    maximizable: false, // Disable fullscreen button
	transparent: false,
	webPreferences: {
		nodeIntegration: false,
		contextIsolation: true,
		preload: path.join(__dirname, 'preload.js'),
	}
}

app.on('ready', () => {
    //init functions
    createMainWindow();
    createTray();
    registerGlobalShortcuts();
	
    //load offline website
    mainWindow.loadFile('./ui/index.html');

	ipcMain.on('start-capture', async (event) => {
		await startScreenCapture();
	});

	ipcMain.on('capture-area', async (event, bounds) => {
		await captureSelectedArea(bounds);
	});

	ipcMain.on('cancel-capture', (event) => {
		if (captureWindow && !captureWindow.isDestroyed()) {
			captureWindow.close();
			captureWindow = null;
		}
		captureImage = null;
		isCapturing = false; // Reset flag when cancelled
	});

	ipcMain.on('get-language-setting', (event) => {
		event.reply('language-setting', currentLanguage);
	});

	ipcMain.on('get-autocopy-setting', (event) => {
		event.reply('autocopy-setting', autoCopyEnabled);
	});

	ipcMain.on('auto-copy-text', (event, text) => {
		if (autoCopyEnabled) {
			clipboard.writeText(text);
		}
	});

	// Window control handlers
	ipcMain.on('window-minimize', () => {
		mainWindow.minimize();
	});

	ipcMain.on('window-close', () => {
		mainWindow.close();
	});
	
});

async function startScreenCapture() {
	try {
		// Prevent multiple simultaneous captures
		if (isCapturing) {
			console.log('Capture already in progress, ignoring request');
			return;
		}
		
		isCapturing = true;
		
		// Prevent multiple capture windows - close existing one first
		if (captureWindow && !captureWindow.isDestroyed()) {
			captureWindow.close();
			captureWindow = null;
		}
		
		// Capture the display the mouse cursor is currently on
		captureDisplay = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
		const { bounds } = captureDisplay;
		
		// Take the screenshot before the overlay appears
		captureImage = await grabDisplay(captureDisplay);
		
		// Create capture window covering the active display
		captureWindow = new BrowserWindow({
			width: bounds.width,
			height: bounds.height,
			x: bounds.x,
			y: bounds.y,
			transparent: false,
			frame: false,
			alwaysOnTop: true,
			skipTaskbar: true,
			show: false,
			backgroundColor: '#000000',
			webPreferences: {
				nodeIntegration: false,
				contextIsolation: true,
				preload: path.join(__dirname, 'preload.js')
			}
		});

		// Re-apply bounds: Windows can misplace a new window on a display
		// whose scaling differs from the primary display
		captureWindow.setBounds(bounds);

		// Handle capture window close event
		captureWindow.on('closed', () => {
			captureWindow = null;
			isCapturing = false; // Reset flag when window closes
		});

		if (captureImage) {
			const screenshot = captureImage.toDataURL();
			
			// Load capture interface and wait for it to be ready
			await captureWindow.loadFile('./ui/capture.html');
			
			// Wait a brief moment for the page to fully load
			await new Promise(resolve => setTimeout(resolve, 100));
			
			// Send screenshot data and show window
			captureWindow.webContents.send('screenshot-ready', screenshot);
			captureWindow.show();
			captureWindow.focus();
		} else {
			// If no screenshot available, just show the capture window
			await captureWindow.loadFile('./ui/capture.html');
			captureWindow.show();
			captureWindow.focus();
		}
		captureWindow.setBounds(bounds);
	} catch (error) {
		console.error('Screen capture error:', error);
		isCapturing = false; // Reset flag on error
	}
}

// Screenshot one display at its full pixel resolution
async function grabDisplay(display) {
	const scale = display.scaleFactor || 1;
	const sources = await desktopCapturer.getSources({
		types: ['screen'],
		thumbnailSize: {
			width: Math.round(display.bounds.width * scale),
			height: Math.round(display.bounds.height * scale)
		}
	});
	if (sources.length === 0) return null;

	// Match the source to the display; fall back to display order if
	// the source has no display id
	let source = sources.find(s => s.display_id === String(display.id));
	if (!source) {
		const index = screen.getAllDisplays().findIndex(d => d.id === display.id);
		source = sources[index] || sources[0];
	}
	return source.thumbnail;
}

async function captureSelectedArea(bounds) {
	try {
		// Use the screenshot taken when the capture started
		const screenshot = captureImage;
		captureImage = null;

		if (screenshot && captureDisplay) {
			// Selection is in window (DIP) coordinates; convert to image pixels
			const imgSize = screenshot.getSize();
			const sx = imgSize.width / captureDisplay.bounds.width;
			const sy = imgSize.height / captureDisplay.bounds.height;
			const x = Math.max(0, Math.round(bounds.x * sx));
			const y = Math.max(0, Math.round(bounds.y * sy));
			const croppedImage = screenshot.crop({
				x,
				y,
				width: Math.min(imgSize.width - x, Math.round(bounds.width * sx)),
				height: Math.min(imgSize.height - y, Math.round(bounds.height * sy))
			});

			// Convert cropped image to base64 data URL instead of saving to file
			const imageBuffer = croppedImage.toPNG();
			const base64Data = `data:image/png;base64,${imageBuffer.toString('base64')}`;

			// Show main window automatically after successful capture
			if (!mainWindow.isVisible()) {
				mainWindow.show();
			}
			
			// Set window to topmost and focus
			mainWindow.setAlwaysOnTop(true);
			mainWindow.focus();
			mainWindow.moveTop();
			
			// Remove topmost after a short delay to allow normal window behavior
			setTimeout(() => {
				mainWindow.setAlwaysOnTop(false);
			}, 1000);

			// Send base64 data to renderer for OCR processing
			mainWindow.webContents.send('process-ocr', base64Data);
		}

		// Close capture window with proper cleanup
		if (captureWindow && !captureWindow.isDestroyed()) {
			captureWindow.close();
			captureWindow = null;
		}
		
		// Reset capturing flag
		isCapturing = false;
	} catch (error) {
		console.error('Area capture error:', error);
		isCapturing = false; // Reset flag on error
	}
}

function createMainWindow() {
	mainWindow = new BrowserWindow(options);
	mainWindow.setMenuBarVisibility(false);
	
	// Custom close behavior with confirmation
	mainWindow.on('close', (event) => {
		if (!app.isQuiting) {
			event.preventDefault();
			
			// Show dialog asking user preference
			const { dialog } = require('electron');
			const choice = dialog.showMessageBoxSync(mainWindow, {
				type: 'question',
				buttons: ['Minimize to Tray', 'Close Application', 'Cancel'],
				defaultId: 0,
				title: 'FastSnip',
				message: 'What would you like to do?',
				detail: 'FastSnip can minimize to system tray to stay running in the background.'
			});
			
			if (choice === 0) {
				// Minimize to tray
				mainWindow.hide();
			} else if (choice === 1) {
				// Close application - proper cleanup and quit
				app.isQuiting = true;
				
				// Clean up capture window if it exists
				if (captureWindow && !captureWindow.isDestroyed()) {
					captureWindow.close();
					captureWindow = null;
				}
				
				// Unregister global shortcuts
				globalShortcut.unregisterAll();
				
				// Destroy tray
				if (tray) {
					tray.destroy();
					tray = null;
				}
				
				// Force quit the app
				app.quit();
				
				// If app.quit() doesn't work, force exit
				setTimeout(() => {
					process.exit(0);
				}, 1000);
			}
			// choice === 2 is cancel, do nothing
			
			return false;
		}
	});
}

function createTray() {
	// Create tray icon (you can replace this with a proper icon file)
	const icon = nativeImage.createFromPath(path.join(__dirname, 'favicon.ico'));
	tray = new Tray(icon.resize({ width: 16, height: 16 }));
	
	// Create context menu
	updateTrayMenu();
	
	tray.setToolTip('FastSnip - OCR Screen Capture');
	
	// Double click to show main window
	tray.on('double-click', () => {
		if (mainWindow.isVisible()) {
			mainWindow.hide();
		} else {
			mainWindow.show();
		}
	});
}

function updateTrayMenu() {
	const contextMenu = Menu.buildFromTemplate([
		{
			label: '📸 Quick Capture (Ctrl+Shift+T)',
			click: () => {
				startScreenCapture();
			}
		},
		{ type: 'separator' },

		{
			label: 'Language Settings',
			submenu: [
				{
					label: '🌐 Auto Detect (Multi-language)',
					type: 'radio',
					checked: currentLanguage === 'auto',
					click: () => setLanguage('auto')
				},
				{
					label: '🇺🇸 English',
					type: 'radio',
					checked: currentLanguage === 'eng',
					click: () => setLanguage('eng')
				},
				{
					label: '🇹🇼 Traditional Chinese',
					type: 'radio',
					checked: currentLanguage === 'chi_tra',
					click: () => setLanguage('chi_tra')
				},
				{
					label: '🇨🇳 Simplified Chinese',
				 type: 'radio',
					checked: currentLanguage === 'chi_sim',
					click: () => setLanguage('chi_sim')
				},
				{
					label: '🇯🇵 Japanese',
					type: 'radio',
					checked: currentLanguage === 'jpn',
					click: () => setLanguage('jpn')
				},
				{
					label: '🇰🇷 Korean',
					type: 'radio',
					checked: currentLanguage === 'kor',
					click: () => setLanguage('kor')
				},
				{
					label: '🇫🇷 French',
					type: 'radio',
					checked: currentLanguage === 'fra',
					click: () => setLanguage('fra')
				},
				{
					label: '🇩🇪 German',
					type: 'radio',
					checked: currentLanguage === 'deu',
					click: () => setLanguage('deu')
				},
				{
					label: '🇪🇸 Spanish',
					type: 'radio',
					checked: currentLanguage === 'spa',
					click: () => setLanguage('spa')
				},
				{
					label: '🇷🇺 Russian',
					type: 'radio',
					checked: currentLanguage === 'rus',
					click: () => setLanguage('rus')
				},
				{
					label: '🇸🇦 Arabic',
					type: 'radio',
					checked: currentLanguage === 'ara',
					click: () => setLanguage('ara')
				}
			]
		},
		{ type: 'separator' },
		{
			label: '📋 Auto Copy Text',
			type: 'checkbox',
			checked: autoCopyEnabled,
			click: () => toggleAutoCopy()
		},
		{ type: 'separator' },
		{
			label: 'Show Main Window',
			click: () => {
				mainWindow.show();
			}
		},
		{
			label: 'Quit FastSnip',
			click: () => {
				app.isQuiting = true;
				
				// Clean up capture window if it exists
				if (captureWindow && !captureWindow.isDestroyed()) {
					captureWindow.close();
					captureWindow = null;
				}
				
				// Unregister global shortcuts
				globalShortcut.unregisterAll();
				
				// Destroy tray
				if (tray) {
					tray.destroy();
					tray = null;
				}
				
				// Force quit the app
				app.quit();
				
				// If app.quit() doesn't work, force exit
				setTimeout(() => {
					process.exit(0);
				}, 1000);
			}
		}
	]);
	
	tray.setContextMenu(contextMenu);
}



function setLanguage(language) {
	currentLanguage = language;
	updateTrayMenu(); // Update radio button states
	
	// Notify renderer of language change
	if (mainWindow && mainWindow.webContents) {
		mainWindow.webContents.send('language-changed', language);
	}
}

function toggleAutoCopy() {
	autoCopyEnabled = !autoCopyEnabled;
	updateTrayMenu(); // Update checkbox state
	
	// Notify renderer of auto-copy setting change
	if (mainWindow && mainWindow.webContents) {
		mainWindow.webContents.send('autocopy-changed', autoCopyEnabled);
	}
}

function registerGlobalShortcuts() {
	// Register Ctrl+Shift+T for quick screen capture
	const ret = globalShortcut.register('CommandOrControl+Shift+T', () => {
		console.log('Global hotkey triggered: Ctrl+Shift+T');
		startScreenCapture();
	});

	if (!ret) {
		console.log('Failed to register global shortcut: CommandOrControl+Shift+T');
	} else {
		console.log('Global shortcut registered: Ctrl+Shift+T for screen capture');
	}
}

// Prevent app from closing when all windows are closed (stay in tray)
app.on('window-all-closed', () => {
	// Don't quit on macOS
	if (process.platform !== 'darwin') {
		// Keep app running in tray
	}
});

app.on('activate', () => {
	if (mainWindow === null) {
		createMainWindow();
	}
});

app.on('before-quit', () => {
	// Clean up capture window if it exists
	if (captureWindow && !captureWindow.isDestroyed()) {
		captureWindow.close();
		captureWindow = null;
	}
	
	// Unregister all global shortcuts
	globalShortcut.unregisterAll();
	
	// Clean up tray icon before quitting app
	if (tray) {
		tray.destroy();
		tray = null;
	}
});

app.on('will-quit', () => {
	// Final cleanup - unregister all global shortcuts
	globalShortcut.unregisterAll();
});
