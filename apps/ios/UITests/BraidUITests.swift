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
        demo.tap()
        let task = app.staticTexts["梳理移动端导航"]
        XCTAssertTrue(task.waitForExistence(timeout: 5))
        capture("Tasks")
        task.tap()
        let message = app.staticTexts["手机和平板如何共用任务列表？"]
        XCTAssertTrue(message.waitForExistence(timeout: 5))
        capture("Conversation")
    }
}
