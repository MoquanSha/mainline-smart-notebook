//go:build darwin && !js

#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>
#include "webview_darwin.h"

extern void goRunDispatched(uint64_t id);
extern void goOnMemoryTrim(void);

static NSWindow *gWindow = nil;
static WKWebView *gWebView = nil;
static id gDelegate = nil;
static BOOL gRunning = NO;
static int gLoadRetryCount = 0;

static void ml_post_wakeup_event(void) {
	NSEvent *ev = [NSEvent otherEventWithType:NSEventTypeApplicationDefined
	                                 location:NSMakePoint(0, 0)
	                            modifierFlags:0
	                                timestamp:0
	                             windowNumber:0
	                                  context:nil
	                                  subtype:0
	                                    data1:0
	                                    data2:0];
	if (ev != nil) {
		[NSApp postEvent:ev atStart:YES];
	}
}

static void ml_trim_caches(void) {
	[[NSURLCache sharedURLCache] removeAllCachedResponses];
	goOnMemoryTrim();
}

static void ml_layout_traffic_lights(NSWindow *win) {
	if (win == nil || ([win styleMask] & NSWindowStyleMaskFullScreen) != 0) return;
	NSButton *closeBtn = [win standardWindowButton:NSWindowCloseButton];
	NSButton *miniBtn = [win standardWindowButton:NSWindowMiniaturizeButton];
	NSButton *zoomBtn = [win standardWindowButton:NSWindowZoomButton];
	if (!closeBtn || !miniBtn || !zoomBtn) return;
	NSView *container = [closeBtn superview];
	if (!container) return;
	CGFloat topInset = 13.0;
	CGFloat y = NSHeight(container.bounds) - topInset - NSHeight(closeBtn.frame);
	[closeBtn setFrameOrigin:NSMakePoint(18.0, y)];
	[miniBtn setFrameOrigin:NSMakePoint(38.0, y)];
	[zoomBtn setFrameOrigin:NSMakePoint(58.0, y)];
}

@interface MLAppDelegate : NSObject <NSApplicationDelegate, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler>
@end

@implementation MLAppDelegate

- (BOOL)applicationShouldTerminateAfterLastWindowClosed:(NSApplication *)sender {
	return NO;
}

- (BOOL)applicationShouldHandleReopen:(NSApplication *)sender hasVisibleWindows:(BOOL)flag {
	if (gWindow != nil) {
		if ([gWindow isMiniaturized]) {
			[gWindow deminiaturize:nil];
		}
		[gWindow makeKeyAndOrderFront:nil];
		[NSApp activateIgnoringOtherApps:YES];
	}
	return YES;
}

- (NSApplicationTerminateReply)applicationShouldTerminate:(NSApplication *)sender {
	ml_webview_terminate();
	return NSTerminateCancel;
}

- (void)applicationDidHide:(NSNotification *)notification {
	ml_trim_caches();
}

- (void)windowDidMiniaturize:(NSNotification *)notification {
	ml_trim_caches();
}

- (void)windowDidResize:(NSNotification *)notification {
	ml_layout_traffic_lights(gWindow);
}

- (void)windowDidExitFullScreen:(NSNotification *)notification {
	ml_layout_traffic_lights(gWindow);
}

- (void)windowWillClose:(NSNotification *)notification {
	gWindow = nil;
	if (gRunning) {
		gRunning = NO;
		[NSApp stop:nil];
		ml_post_wakeup_event();
	}
}

- (void)reloadPage:(id)sender {
	if (gWebView != nil) {
		[gWebView reload];
	}
}

- (void)userContentController:(WKUserContentController *)userContentController didReceiveScriptMessage:(WKScriptMessage *)message {
	if (![message.name isEqualToString:@"macWindow"] || gWindow == nil) return;
	NSString *cmd = [message.body isKindOfClass:[NSString class]] ? (NSString *)message.body : @"";
	if ([cmd isEqualToString:@"drag"]) {
		NSPoint loc = [gWindow mouseLocationOutsideOfEventStream];
		NSEvent *dragEv = [NSEvent mouseEventWithType:NSEventTypeLeftMouseDown
		                                     location:loc
		                                modifierFlags:0
		                                    timestamp:[[NSProcessInfo processInfo] systemUptime]
		                                 windowNumber:[gWindow windowNumber]
		                                      context:nil
		                                  eventNumber:0
		                                   clickCount:1
		                                     pressure:1.0];
		if (dragEv != nil) {
			[gWindow performWindowDragWithEvent:dragEv];
		}
	} else if ([cmd isEqualToString:@"zoom"]) {
		[gWindow zoom:nil];
	} else if ([cmd isEqualToString:@"appearance:light"]) {
		[NSApp setAppearance:[NSAppearance appearanceNamed:NSAppearanceNameAqua]];
	} else if ([cmd isEqualToString:@"appearance:dark"]) {
		[NSApp setAppearance:[NSAppearance appearanceNamed:NSAppearanceNameDarkAqua]];
	} else if ([cmd isEqualToString:@"appearance:auto"]) {
		[NSApp setAppearance:nil];
	}
}

// Keep external https:// links opening in the system browser while allowing all loopback pages.
- (void)webView:(WKWebView *)webView decidePolicyForNavigationAction:(WKNavigationAction *)navigationAction decisionHandler:(void (^)(WKNavigationActionPolicy))decisionHandler {
	NSURL *url = navigationAction.request.URL;
	if (url == nil) {
		decisionHandler(WKNavigationActionPolicyCancel);
		return;
	}
	NSString *scheme = [url.scheme lowercaseString];
	if ([scheme isEqualToString:@"about"] || [scheme isEqualToString:@"blob"] || [scheme isEqualToString:@"data"]) {
		decisionHandler(WKNavigationActionPolicyAllow);
		return;
	}
	NSString *host = [url.host lowercaseString] ?: @"";
	BOOL isLoopback = [host isEqualToString:@"127.0.0.1"] ||
	                  [host isEqualToString:@"localhost"] ||
	                  [host hasSuffix:@".localhost"];
	if (isLoopback && [scheme isEqualToString:@"http"]) {
		if (navigationAction.targetFrame == nil) {
			[webView loadRequest:navigationAction.request];
			decisionHandler(WKNavigationActionPolicyCancel);
			return;
		}
		decisionHandler(WKNavigationActionPolicyAllow);
		return;
	}
	if ([scheme isEqualToString:@"https"] || [scheme isEqualToString:@"http"] || [scheme isEqualToString:@"mailto"]) {
		[[NSWorkspace sharedWorkspace] openURL:url];
	}
	decisionHandler(WKNavigationActionPolicyCancel);
}

- (void)webView:(WKWebView *)webView didFinishNavigation:(WKNavigation *)navigation {
	gLoadRetryCount = 0;
}

- (void)webView:(WKWebView *)webView didFailProvisionalNavigation:(WKNavigation *)navigation withError:(NSError *)error {
	if (error.code == NSURLErrorCancelled) return;
	NSURL *failedURL = error.userInfo[NSURLErrorFailingURLErrorKey];
	if (failedURL != nil && [failedURL.host isEqualToString:@"127.0.0.1"] && gLoadRetryCount < 3) {
		gLoadRetryCount++;
		dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(400 * NSEC_PER_MSEC)), dispatch_get_main_queue(), ^{
			if (gWebView != nil && (gWebView.URL == nil || [gWebView.URL.absoluteString isEqualToString:@"about:blank"])) {
				[gWebView loadRequest:[NSURLRequest requestWithURL:failedURL]];
			}
		});
	}
}

- (void)webViewWebContentProcessDidTerminate:(WKWebView *)webView {
	if (webView != nil) {
		[webView reload];
	}
}

- (WKWebView *)webView:(WKWebView *)webView createWebViewWithConfiguration:(WKWebViewConfiguration *)configuration forNavigationAction:(WKNavigationAction *)navigationAction windowFeatures:(WKWindowFeatures *)windowFeatures {
	NSURL *url = navigationAction.request.URL;
	if (url != nil) {
		[[NSWorkspace sharedWorkspace] openURL:url];
	}
	return nil;
}

- (void)webView:(WKWebView *)webView runJavaScriptAlertPanelWithMessage:(NSString *)message initiatedByFrame:(WKFrameInfo *)frame completionHandler:(void (^)(void))completionHandler {
	NSAlert *alert = [[NSAlert alloc] init];
	[alert setAlertStyle:NSAlertStyleInformational];
	[alert setMessageText:@"主线笔记"];
	[alert setInformativeText:message ?: @""];
	[alert addButtonWithTitle:@"确定"];
	if (gWindow != nil) {
		[alert beginSheetModalForWindow:gWindow completionHandler:^(NSModalResponse returnCode) {
			completionHandler();
		}];
	} else {
		[alert runModal];
		completionHandler();
	}
}

- (void)webView:(WKWebView *)webView runJavaScriptConfirmPanelWithMessage:(NSString *)message initiatedByFrame:(WKFrameInfo *)frame completionHandler:(void (^)(BOOL))completionHandler {
	NSAlert *alert = [[NSAlert alloc] init];
	[alert setAlertStyle:NSAlertStyleWarning];
	[alert setMessageText:@"主线笔记"];
	[alert setInformativeText:message ?: @""];
	[alert addButtonWithTitle:@"确定"];
	[alert addButtonWithTitle:@"取消"];
	if (gWindow != nil) {
		[alert beginSheetModalForWindow:gWindow completionHandler:^(NSModalResponse returnCode) {
			completionHandler(returnCode == NSAlertFirstButtonReturn);
		}];
	} else {
		NSModalResponse resp = [alert runModal];
		completionHandler(resp == NSAlertFirstButtonReturn);
	}
}

- (void)webView:(WKWebView *)webView runJavaScriptTextInputPanelWithPrompt:(NSString *)prompt defaultText:(NSString *)defaultText initiatedByFrame:(WKFrameInfo *)frame completionHandler:(void (^)(NSString *))completionHandler {
	NSAlert *alert = [[NSAlert alloc] init];
	[alert setMessageText:@"主线笔记"];
	[alert setInformativeText:prompt ?: @""];
	[alert addButtonWithTitle:@"确定"];
	[alert addButtonWithTitle:@"取消"];
	NSTextField *input = [[NSTextField alloc] initWithFrame:NSMakeRect(0, 0, 280, 24)];
	[input setStringValue:defaultText ?: @""];
	[alert setAccessoryView:input];
	if (gWindow != nil) {
		[alert beginSheetModalForWindow:gWindow completionHandler:^(NSModalResponse returnCode) {
			if (returnCode == NSAlertFirstButtonReturn) {
				[input validateEditing];
				completionHandler([input stringValue]);
			} else {
				completionHandler(nil);
			}
		}];
	} else {
		if ([alert runModal] == NSAlertFirstButtonReturn) {
			[input validateEditing];
			completionHandler([input stringValue]);
		} else {
			completionHandler(nil);
		}
	}
}

- (void)webView:(WKWebView *)webView runOpenPanelWithParameters:(WKOpenPanelParameters *)parameters initiatedByFrame:(WKFrameInfo *)frame completionHandler:(void (^)(NSArray<NSURL *> *))completionHandler {
	NSOpenPanel *panel = [NSOpenPanel openPanel];
	[panel setCanChooseFiles:YES];
	[panel setAllowsMultipleSelection:parameters.allowsMultipleSelection];
	if (@available(macOS 11.3, *)) {
		[panel setCanChooseDirectories:parameters.allowsDirectories];
	} else {
		[panel setCanChooseDirectories:NO];
	}
	if (gWindow != nil) {
		[panel beginSheetModalForWindow:gWindow completionHandler:^(NSModalResponse result) {
			completionHandler(result == NSModalResponseOK ? [panel URLs] : nil);
		}];
	} else {
		NSModalResponse result = [panel runModal];
		completionHandler(result == NSModalResponseOK ? [panel URLs] : nil);
	}
}

@end

static void ml_setup_menus(id target) {
	NSMenu *menubar = [[NSMenu alloc] init];
	[NSApp setMainMenu:menubar];

	// App Menu
	NSMenuItem *appMenuItem = [[NSMenuItem alloc] init];
	[menubar addItem:appMenuItem];
	NSMenu *appMenu = [[NSMenu alloc] initWithTitle:@"主线笔记"];
	[appMenu addItemWithTitle:@"关于主线笔记" action:@selector(orderFrontStandardAboutPanel:) keyEquivalent:@""];
	[appMenu addItem:[NSMenuItem separatorItem]];
	[appMenu addItemWithTitle:@"隐藏主线笔记" action:@selector(hide:) keyEquivalent:@"h"];
	NSMenuItem *hideOthers = [appMenu addItemWithTitle:@"隐藏其他" action:@selector(hideOtherApplications:) keyEquivalent:@"h"];
	[hideOthers setKeyEquivalentModifierMask:(NSEventModifierFlagCommand | NSEventModifierFlagOption)];
	[appMenu addItemWithTitle:@"全部显示" action:@selector(unhideAllApplications:) keyEquivalent:@""];
	[appMenu addItem:[NSMenuItem separatorItem]];
	[appMenu addItemWithTitle:@"退出主线笔记" action:@selector(terminate:) keyEquivalent:@"q"];
	[appMenuItem setSubmenu:appMenu];

	// Edit Menu (enables Cmd+Z/X/C/V/A inside WKWebView inputs)
	NSMenuItem *editMenuItem = [[NSMenuItem alloc] init];
	[menubar addItem:editMenuItem];
	NSMenu *editMenu = [[NSMenu alloc] initWithTitle:@"编辑"];
	[editMenu addItemWithTitle:@"撤销" action:NSSelectorFromString(@"undo:") keyEquivalent:@"z"];
	NSMenuItem *redoItem = [editMenu addItemWithTitle:@"重做" action:NSSelectorFromString(@"redo:") keyEquivalent:@"Z"];
	[redoItem setKeyEquivalentModifierMask:(NSEventModifierFlagCommand | NSEventModifierFlagShift)];
	[editMenu addItem:[NSMenuItem separatorItem]];
	[editMenu addItemWithTitle:@"剪切" action:@selector(cut:) keyEquivalent:@"x"];
	[editMenu addItemWithTitle:@"拷贝" action:@selector(copy:) keyEquivalent:@"c"];
	[editMenu addItemWithTitle:@"粘贴" action:@selector(paste:) keyEquivalent:@"v"];
	[editMenu addItemWithTitle:@"全选" action:@selector(selectAll:) keyEquivalent:@"a"];
	[editMenuItem setSubmenu:editMenu];

	// View Menu
	NSMenuItem *viewMenuItem = [[NSMenuItem alloc] init];
	[menubar addItem:viewMenuItem];
	NSMenu *viewMenu = [[NSMenu alloc] initWithTitle:@"视图"];
	NSMenuItem *reloadItem = [[NSMenuItem alloc] initWithTitle:@"重新加载页面" action:@selector(reloadPage:) keyEquivalent:@"r"];
	[reloadItem setTarget:target];
	[viewMenu addItem:reloadItem];
	[viewMenu addItem:[NSMenuItem separatorItem]];
	NSMenuItem *fullScreen = [viewMenu addItemWithTitle:@"进入全屏幕" action:@selector(toggleFullScreen:) keyEquivalent:@"f"];
	[fullScreen setKeyEquivalentModifierMask:(NSEventModifierFlagCommand | NSEventModifierFlagControl)];
	[viewMenuItem setSubmenu:viewMenu];

	// Window Menu
	NSMenuItem *winMenuItem = [[NSMenuItem alloc] init];
	[menubar addItem:winMenuItem];
	NSMenu *winMenu = [[NSMenu alloc] initWithTitle:@"窗口"];
	[winMenu addItemWithTitle:@"最小化" action:@selector(performMiniaturize:) keyEquivalent:@"m"];
	[winMenu addItemWithTitle:@"缩放" action:@selector(performZoom:) keyEquivalent:@""];
	[winMenu addItem:[NSMenuItem separatorItem]];
	[winMenu addItemWithTitle:@"关闭窗口" action:@selector(performClose:) keyEquivalent:@"w"];
	[winMenuItem setSubmenu:winMenu];
	[NSApp setWindowsMenu:winMenu];
}

static NSSize ml_clamped_size(int width, int height) {
	CGFloat w = (CGFloat)width;
	CGFloat h = (CGFloat)height;
	NSScreen *screen = [gWindow screen] ?: [NSScreen mainScreen];
	if (screen != nil) {
		NSRect vis = [screen visibleFrame];
		if (w > vis.size.width - 20) {
			w = vis.size.width - 20;
		}
		if (h > vis.size.height - 24) {
			h = vis.size.height - 24;
		}
	}
	return NSMakeSize(w, h);
}

int ml_webview_create(const char *title, int width, int height, const unsigned char *uuid_bytes, const char *icon_path) {
	@autoreleasepool {
		// Cap URL caches aggressively to keep idle memory footprint low.
		NSURLCache *cache = [[NSURLCache alloc] initWithMemoryCapacity:2 * 1024 * 1024
		                                                  diskCapacity:8 * 1024 * 1024
		                                                      diskPath:nil];
		[NSURLCache setSharedURLCache:cache];

		[NSApplication sharedApplication];
		[NSApp setActivationPolicy:NSApplicationActivationPolicyRegular];

		MLAppDelegate *delegate = [[MLAppDelegate alloc] init];
		gDelegate = delegate;
		[NSApp setDelegate:delegate];
		ml_setup_menus(delegate);

		NSString *bundlePath = [[NSBundle mainBundle] bundlePath] ?: @"";
		if (![bundlePath hasSuffix:@".app"] && icon_path != NULL && icon_path[0] != '\0') {
			NSString *nsIcon = [NSString stringWithUTF8String:icon_path];
			NSImage *img = [[NSImage alloc] initWithContentsOfFile:nsIcon];
			if (img != nil) {
				[NSApp setApplicationIconImage:img];
			}
		}

		WKWebViewConfiguration *cfg = [[WKWebViewConfiguration alloc] init];
		cfg.allowsAirPlayForMediaPlayback = NO;
		[cfg.userContentController addScriptMessageHandler:delegate name:@"macWindow"];
		if (@available(macOS 14.0, *)) {
			if (uuid_bytes != NULL) {
				NSUUID *uuid = [[NSUUID alloc] initWithUUIDBytes:uuid_bytes];
				if (uuid != nil) {
					cfg.websiteDataStore = [WKWebsiteDataStore dataStoreForIdentifier:uuid];
				}
			}
		}

		NSSize initialSize = ml_clamped_size(width, height);
		NSRect rect = NSMakeRect(0, 0, initialSize.width, initialSize.height);
		NSUInteger style = NSWindowStyleMaskTitled |
		                   NSWindowStyleMaskClosable |
		                   NSWindowStyleMaskMiniaturizable |
		                   NSWindowStyleMaskResizable |
		                   NSWindowStyleMaskFullSizeContentView;
		gWindow = [[NSWindow alloc] initWithContentRect:rect
		                                      styleMask:style
		                                        backing:NSBackingStoreBuffered
		                                          defer:NO];
		if (gWindow == nil) {
			return 0;
		}
		[gWindow setReleasedWhenClosed:NO];
		[gWindow setDelegate:delegate];
		[gWindow setTitlebarAppearsTransparent:YES];
		[gWindow setTitleVisibility:NSWindowTitleHidden];
		[gWindow setMovableByWindowBackground:NO];
		[gWindow setCollectionBehavior:NSWindowCollectionBehaviorFullScreenPrimary];
		[gWindow setBackgroundColor:[NSColor colorWithSRGBRed:0.9686 green:0.9725 blue:0.9804 alpha:1.0]];
		if (title != NULL) {
			[gWindow setTitle:[NSString stringWithUTF8String:title]];
		}
		[gWindow setContentMinSize:NSMakeSize(820, 540)];

		gWebView = [[WKWebView alloc] initWithFrame:[[gWindow contentView] bounds] configuration:cfg];
		if (gWebView == nil) {
			gWindow = nil;
			return 0;
		}
		[gWebView setAutoresizingMask:(NSViewWidthSizable | NSViewHeightSizable)];
		[gWebView setNavigationDelegate:delegate];
		[gWebView setUIDelegate:delegate];
		if ([gWebView respondsToSelector:@selector(setValue:forKey:)]) {
			@try {
				[gWebView setValue:@(NO) forKey:@"drawsBackground"];
			} @catch (NSException *exception) {}
		}

		[gWindow setContentView:gWebView];
		ml_layout_traffic_lights(gWindow);
		[gWindow center];
		[gWindow makeKeyAndOrderFront:nil];
		[NSApp activateIgnoringOtherApps:YES];
		return 1;
	}
}

void ml_webview_run(void) {
	@autoreleasepool {
		gRunning = YES;
		[NSApp run];
		gRunning = NO;
	}
}

void ml_webview_terminate(void) {
	dispatch_async(dispatch_get_main_queue(), ^{
		@autoreleasepool {
			if (gRunning) {
				gRunning = NO;
				[NSApp stop:nil];
				ml_post_wakeup_event();
			}
		}
	});
}

void ml_webview_destroy(void) {
	@autoreleasepool {
		if (gWebView != nil) {
			[[gWebView.configuration userContentController] removeAllUserScripts];
			[gWebView stopLoading];
			[gWebView setNavigationDelegate:nil];
			[gWebView setUIDelegate:nil];
			gWebView = nil;
		}
		if (gWindow != nil) {
			[gWindow setDelegate:nil];
			[gWindow close];
			gWindow = nil;
		}
		[[NSURLCache sharedURLCache] removeAllCachedResponses];
		gDelegate = nil;
	}
}

void ml_webview_dispatch(uint64_t id) {
	dispatch_async(dispatch_get_main_queue(), ^{
		@autoreleasepool {
			goRunDispatched(id);
		}
	});
}

void ml_webview_set_size(int width, int height, int min_width, int min_height) {
	@autoreleasepool {
		if (gWindow == nil) return;
		NSSize minSz = NSMakeSize((CGFloat)min_width, (CGFloat)min_height);
		NSSize clampedMin = ml_clamped_size(min_width, min_height);
		if (minSz.width > clampedMin.width) minSz.width = clampedMin.width;
		if (minSz.height > clampedMin.height) minSz.height = clampedMin.height;
		[gWindow setContentMinSize:minSz];

		if (([gWindow styleMask] & NSWindowStyleMaskFullScreen) != 0) {
			return;
		}
		NSSize target = ml_clamped_size(width, height);
		NSRect frame = [gWindow frame];
		NSRect contentRect = [gWindow contentRectForFrameRect:frame];
		CGFloat dy = target.height - contentRect.size.height;
		contentRect.size = target;
		contentRect.origin.y -= dy;
		NSRect newFrame = [gWindow frameRectForContentRect:contentRect];
		NSScreen *screen = [gWindow screen] ?: [NSScreen mainScreen];
		if (screen != nil) {
			NSRect vis = [screen visibleFrame];
			if (newFrame.origin.x < vis.origin.x) newFrame.origin.x = vis.origin.x + 10;
			if (NSMaxX(newFrame) > NSMaxX(vis)) newFrame.origin.x = NSMaxX(vis) - newFrame.size.width - 10;
			if (newFrame.origin.y < vis.origin.y) newFrame.origin.y = vis.origin.y + 10;
			if (NSMaxY(newFrame) > NSMaxY(vis)) newFrame.origin.y = NSMaxY(vis) - newFrame.size.height - 10;
		}
		[gWindow setFrame:newFrame display:YES animate:NO];
		ml_layout_traffic_lights(gWindow);
	}
}

void ml_webview_load(const char *script, const char *url) {
	@autoreleasepool {
		if (gWebView == nil || url == nil) return;
		WKUserContentController *ucc = gWebView.configuration.userContentController;
		[ucc removeAllUserScripts];
		if (script != NULL && script[0] != '\0') {
			NSString *nsScript = [NSString stringWithUTF8String:script];
			if (nsScript != nil) {
				WKUserScript *us = [[WKUserScript alloc] initWithSource:nsScript
				                                          injectionTime:WKUserScriptInjectionTimeAtDocumentStart
				                                       forMainFrameOnly:YES];
				[ucc addUserScript:us];
			}
		}
		[[NSURLCache sharedURLCache] removeAllCachedResponses];
		gLoadRetryCount = 0;
		NSString *nsURL = [NSString stringWithUTF8String:url];
		NSURL *u = [NSURL URLWithString:nsURL];
		if (u != nil) {
			[gWebView loadRequest:[NSURLRequest requestWithURL:u]];
		}
	}
}

void ml_webview_navigate(const char *url) {
	@autoreleasepool {
		if (gWebView == nil || url == nil) return;
		gLoadRetryCount = 0;
		NSString *nsURL = [NSString stringWithUTF8String:url];
		NSURL *u = [NSURL URLWithString:nsURL];
		if (u != nil) {
			[gWebView loadRequest:[NSURLRequest requestWithURL:u]];
		}
	}
}

void ml_webview_eval(const char *js) {
	@autoreleasepool {
		if (gWebView == nil || js == nil) return;
		NSString *nsJS = [NSString stringWithUTF8String:js];
		if (nsJS != nil) {
			[gWebView evaluateJavaScript:nsJS completionHandler:nil];
		}
	}
}

void ml_show_error_alert(const char *title, const char *msg) {
	@autoreleasepool {
		[NSApplication sharedApplication];
		NSAlert *alert = [[NSAlert alloc] init];
		[alert setAlertStyle:NSAlertStyleCritical];
		[alert setMessageText:title ? [NSString stringWithUTF8String:title] : @"主线笔记"];
		[alert setInformativeText:msg ? [NSString stringWithUTF8String:msg] : @""];
		[alert addButtonWithTitle:@"确定"];
		[NSApp activateIgnoringOtherApps:YES];
		[alert runModal];
	}
}
