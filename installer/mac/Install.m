#import <Cocoa/Cocoa.h>

static void notice(NSString *title, NSString *message) {
    NSAlert *alert = [NSAlert new];
    alert.messageText = title;
    alert.informativeText = message;
    [alert runModal];
}

static int installCommerce(void) {
    @autoreleasepool {
        NSApplication *app = [NSApplication sharedApplication];
        [app activateIgnoringOtherApps:YES];
        NSAlert *ask = [NSAlert new];
        ask.messageText = @"Add My business to Hermes Desktop";
        ask.informativeText = @"This installs the comercio profile and a private service that starts when you sign in to your Mac. You need Hermes Desktop, Node 26 and PostgreSQL 18. Setup may download npm dependencies. You can use the dashboard without AI. If you enable chat, DeepSeek Flash through OpenCode Go will receive your messages and business tool results. Usage charges may apply.";
        NSButton *go = [NSButton checkboxWithTitle:@"Use the OpenCode Go key in Hermes for chat" target:nil action:nil];
        [go sizeToFit];
        ask.accessoryView = go;
        [ask addButtonWithTitle:@"Install"];
        [ask addButtonWithTitle:@"Cancel"];
        if ([ask runModal] != NSAlertFirstButtonReturn) return 0;
        NSURL *root = NSBundle.mainBundle.bundleURL.URLByDeletingLastPathComponent;
        NSTask *task = [NSTask new];
        task.currentDirectoryURL = root;
        task.executableURL = [NSURL fileURLWithPath:@"/bin/bash"];
        task.arguments = @[@"installer/mac/setup.sh", go.state == NSControlStateValueOn ? @"go" : @"panel"];
        task.standardInput = NSFileHandle.fileHandleWithNullDevice;
        task.standardOutput = NSFileHandle.fileHandleWithNullDevice;
        task.standardError = NSFileHandle.fileHandleWithNullDevice;
        NSAlert *wait = [NSAlert new];
        wait.messageText = @"Preparing your store…";
        wait.informativeText = @"Keep this window open while the profile connects.";
        NSProgressIndicator *indicator = [[NSProgressIndicator alloc] initWithFrame:NSMakeRect(0,0,250,18)];
        wait.accessoryView = indicator;
        [indicator startAnimation:nil];
        [wait.window center];
        [wait.window makeKeyAndOrderFront:nil];
        if (![task launchAndReturnError:nil]) {
            notice(@"Setup could not start", @"Open the installer from the complete release folder.");
            return 1;
        }
        while (task.running) {
            [NSRunLoop.currentRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.1]];
        }
        [wait.window orderOut:nil];
        if (task.terminationStatus != 0) {
            NSDictionary *messages = @{@11:@"Install Hermes Desktop and open it once before continuing.",
                @12:@"Install Node 26 and npm.", @13:@"Install PostgreSQL 18 in its default Homebrew or PostgreSQL location.",
                @14:@"Could not prepare the local database. Check free space, connectivity and store folder permissions.",
                @15:@"The private service could not start. Check Login Items in System Settings.",
                @16:@"Check that the comercio profile and plugin belong to this store. If you enabled chat, check your Go key or try again with chat disabled.",
                @17:@"A comercio profile already exists. Open My business in Hermes to use your existing store."};
            notice(@"Setup incomplete",messages[@(task.terminationStatus)] ?: @"Keep your data and check the requirements in the installation guide.");
            return 1;
        }
        notice(@"Your store is connected", @"In Hermes, select the comercio profile and open My business. If Hermes was already running and you cannot see the panel, save your work and reopen Hermes.");
        NSWorkspaceOpenConfiguration *config = [NSWorkspaceOpenConfiguration configuration];
        config.arguments = @[@"--profile", @"comercio"];
        NSURL *hermes = [NSURL fileURLWithPath:[NSHomeDirectory() stringByAppendingPathComponent:@".hermes/hermes-agent/apps/desktop/release/mac-arm64/Hermes.app"]];
        __block BOOL finished = NO;
        [NSWorkspace.sharedWorkspace openApplicationAtURL:hermes configuration:config completionHandler:^(NSRunningApplication *running, NSError *error) {
            if (error) notice(@"Open Hermes Desktop", @"Select comercio from the profile menu.");
            finished = YES;
        }];
        while (!finished) [NSRunLoop.currentRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.1]];
    }
    return 0;
}

int main(void) {
    @autoreleasepool {
        NSApplication *app = [NSApplication sharedApplication];
        [app setActivationPolicy:NSApplicationActivationPolicyRegular];
        __block int result = 1;
        [NSNotificationCenter.defaultCenter addObserverForName:NSApplicationDidFinishLaunchingNotification
            object:app queue:NSOperationQueue.mainQueue usingBlock:^(NSNotification *note) {
                dispatch_async(dispatch_get_main_queue(), ^{
                    result = installCommerce();
                    [app stop:nil];
                    [app postEvent:[NSEvent otherEventWithType:NSEventTypeApplicationDefined
                        location:NSZeroPoint modifierFlags:0 timestamp:0 windowNumber:0
                        context:nil subtype:0 data1:0 data2:0] atStart:NO];
                });
            }];
        [app run];
        return result;
    }
}
