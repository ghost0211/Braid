import XCTest

final class BraidUITests: XCTestCase {
    @MainActor
    func testOfflineConversation() {
        let app = XCUIApplication()
        app.launchArguments += ["-BraidOfflineTests", "-AppleLanguages", "(zh-Hans)", "-AppleLocale", "zh_CN"]
        app.launch()
        func capture(_ title: String) {
            let attachment = XCTAttachment(screenshot: app.screenshot())
            attachment.name = title
            attachment.lifetime = .keepAlways
            add(attachment)
        }
        let demo = app.buttons["体验离线演示"]
        XCTAssertTrue(demo.waitForExistence(timeout: 10))
        capture("Pairing")
        let scan = app.buttons["扫码添加"]
        XCTAssertTrue(scan.exists)
        XCTAssertTrue(app.buttons["从相册识别"].exists)
        scan.tap()
        let close = app.buttons["关闭"]
        XCTAssertTrue(close.waitForExistence(timeout: 5))
        #if targetEnvironment(simulator)
        XCTAssertTrue(app.staticTexts["无法使用相机"].waitForExistence(timeout: 5))
        #endif
        close.tap()
        demo.tap()
        let task = app.staticTexts["梳理移动端导航"]
        XCTAssertTrue(task.waitForExistence(timeout: 5))
        capture("Tasks")
        XCTAssertTrue(app.buttons["设置"].exists)
        app.buttons["设置"].tap()
        let dark = app.buttons["深色"]
        XCTAssertTrue(dark.waitForExistence(timeout: 5))
        dark.tap()
        capture("DarkSettings")
        app.buttons["浅色"].tap()
        app.buttons["精简"].tap()
        app.buttons["完成"].tap()
        let inbox = app.buttons["待办 2"]
        XCTAssertTrue(inbox.waitForExistence(timeout: 5))
        inbox.tap()
        XCTAssertTrue(app.staticTexts["测试范围"].waitForExistence(timeout: 5))
        capture("Inbox")
        app.buttons["完成"].tap()
        let remote = app.buttons["在Braid · SSH · devbox新建任务"]
        XCTAssertTrue(remote.waitForExistence(timeout: 4))
        remote.tap()
        XCTAssertTrue(app.staticTexts["ssh://devbox/srv/Braid"].waitForExistence(timeout: 4))
        capture("SSH")
        app.buttons["取消"].tap()
        app.buttons["新建任务"].tap()
        XCTAssertTrue(app.staticTexts["审批策略"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["/Projects/Braid"].waitForExistence(timeout: 4))
        capture("NewTask")
        app.buttons["取消"].tap()
        task.tap()
        let message = app.staticTexts["手机和平板如何共用任务列表？"]
        XCTAssertTrue(message.waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["导航方案"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.staticTexts["检索 NavigationStack"].exists)
        capture("Conversation")
        let summary = app.buttons.containing(NSPredicate(format: "label CONTAINS %@", "3 步")).firstMatch
        if summary.exists { summary.tap() }
        else { app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "3 步")).firstMatch.tap() }
        XCTAssertTrue(app.staticTexts["检索 NavigationStack"].waitForExistence(timeout: 4))
        capture("Steps")
        app.buttons["文件改动"].tap()
        let file = app.staticTexts["Dashboard.swift"].firstMatch
        XCTAssertTrue(file.waitForExistence(timeout: 5))
        file.tap()
        XCTAssertTrue(app.staticTexts["+NavigationSplitView {"].waitForExistence(timeout: 5))
        capture("Diff")
    }
}
