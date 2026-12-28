import UIKit
import XCTest
@testable import X5

/// Фото портфолио уходит на сервер не больше 1600 пикселей по длинной стороне.
/// Раньше размер считался в точках экрана: на iPhone ×3 получалось 4800 px.
final class PortfolioPhotoTests: XCTestCase {
    func testLargePhotoIsDownscaledInPixels() throws {
        let source = try XCTUnwrap(Self.jpeg(width: 4000, height: 3000))

        let result = PortfolioPhoto.jpeg(from: source)

        let cg = try XCTUnwrap(UIImage(data: result)?.cgImage)
        XCTAssertEqual(max(cg.width, cg.height), Int(PortfolioPhoto.maxPixelSize))
        XCTAssertEqual(Double(cg.width) / Double(cg.height), 4.0 / 3.0, accuracy: 0.01)
        XCTAssertLessThan(result.count, source.count)
    }

    func testSmallPhotoIsNotUpscaled() throws {
        let source = try XCTUnwrap(Self.jpeg(width: 720, height: 540))

        let cg = try XCTUnwrap(UIImage(data: PortfolioPhoto.jpeg(from: source))?.cgImage)

        XCTAssertEqual(cg.width, 720)
        XCTAssertEqual(cg.height, 540)
    }

    func testNotAnImageIsReturnedAsIs() {
        let data = Data("not an image".utf8)

        XCTAssertEqual(PortfolioPhoto.jpeg(from: data), data)
    }

    private static func jpeg(width: Int, height: Int) -> Data? {
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let image = UIGraphicsImageRenderer(
            size: CGSize(width: width, height: height),
            format: format
        ).image { context in
            UIColor.systemTeal.setFill()
            context.fill(CGRect(x: 0, y: 0, width: width, height: height))
        }
        return image.jpegData(compressionQuality: 0.95)
    }
}
