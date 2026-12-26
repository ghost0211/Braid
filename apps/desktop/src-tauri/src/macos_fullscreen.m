#import <Cocoa/Cocoa.h>
#import <objc/runtime.h>

// AppKit reads this preference at launch. Keep the override in this process
// and preserve the rest of the command-line defaults.
void braid_prepare_fullscreen(void) {
    @autoreleasepool {
        NSUserDefaults *defaults = NSUserDefaults.standardUserDefaults;
        NSMutableDictionary *arguments = [[defaults volatileDomainForName:NSArgumentDomain] mutableCopy];
        arguments[@"AppleMenuBarVisibleInFullscreen"] = @YES;
        [defaults setVolatileDomain:arguments forName:NSArgumentDomain];
    }
}

// AppKit moves the title bar to a transparent child window in its own Space.
// Braid already provides the three controls in the full-screen WebView.
@interface BraidFullscreen : NSObject
@property(nonatomic, weak) NSWindow *overlay;
@property(nonatomic) BOOL wasHidden;
@property(nonatomic) BOOL ignoredMouseEvents;
@property(nonatomic) BOOL hadShadow;
@end

@implementation BraidFullscreen
- (void)entered:(NSNotification *)notification {
    NSWindow *window = notification.object;
    NSButton *close = [window standardWindowButton:NSWindowCloseButton];
    NSWindow *overlay = close.window;
    // Never hide the main window, or any unrelated AppKit panel.
    if (!overlay || overlay == window || overlay.parentWindow != window ||
        ![close isDescendantOf:overlay.contentView] || self.overlay == overlay) {
        return;
    }
    self.overlay = overlay;
    self.wasHidden = overlay.contentView.hidden;
    self.ignoredMouseEvents = overlay.ignoresMouseEvents;
    self.hadShadow = overlay.hasShadow;
    overlay.contentView.hidden = YES;
    overlay.ignoresMouseEvents = YES;
    overlay.hasShadow = NO;
}

- (void)exited:(NSNotification *)notification {
    NSWindow *overlay = self.overlay;
    overlay.contentView.hidden = self.wasHidden;
    overlay.ignoresMouseEvents = self.ignoredMouseEvents;
    overlay.hasShadow = self.hadShadow;
    self.overlay = nil;
}
@end

void braid_observe_fullscreen(NSWindow *window) {
    static char key;
    BraidFullscreen *observer = [BraidFullscreen new];
    objc_setAssociatedObject(window, &key, observer, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
    NSNotificationCenter *center = NSNotificationCenter.defaultCenter;
    [center addObserver:observer selector:@selector(entered:)
                   name:NSWindowDidEnterFullScreenNotification object:window];
    [center addObserver:observer selector:@selector(exited:)
                   name:NSWindowDidExitFullScreenNotification object:window];
}
