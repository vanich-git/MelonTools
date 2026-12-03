import XCTest
@testable import MelonTools

/// API-key pools: a source carries `extraKeys`, the gateway config renders
/// the whole pool into `keys:`, and a single-key source stays exactly the
/// shape the pre-pool renderer produced.
final class ModelSourcesKeyPoolTests: XCTestCase {
    private func source(apiKey: String = "id.secret", extraKeys: [String]? = nil) -> ModelSource {
        ModelSource(
            id: "zai",
            kind: .zai,
            title: "Z.ai",
            baseURL: "https://api.z.ai/api/coding/paas/v4",
            apiKey: apiKey,
            enabled: true,
            models: [SourceModel(
                id: "glm-5.3",
                display: "GLM-5.3",
                contextLength: 1_000_000,
                enabled: true,
                alias: "zai/glm-5.3"
            )],
            extraKeys: extraKeys
        )
    }

    func testRendersTheWholePoolInOrder() {
        let yaml = ModelSourcesStore.gatewayYAML(sources: [source(extraKeys: ["id.secret2", " id.secret3 "])])
        XCTAssertTrue(yaml.contains("        - api-key: \"id.secret\"\n"), yaml)
        XCTAssertTrue(yaml.contains("        - api-key: \"id.secret2\"\n"), yaml)
        XCTAssertTrue(yaml.contains("        - api-key: \"id.secret3\"\n"), yaml)
        let head = yaml.range(of: "- api-key: \"id.secret\"\n")!.lowerBound
        let second = yaml.range(of: "- api-key: \"id.secret2\"")!.lowerBound
        let third = yaml.range(of: "- api-key: \"id.secret3\"")!.lowerBound
        XCTAssertLessThan(head, second)
        XCTAssertLessThan(second, third)
    }

    func testEmptyAndDuplicateExtrasAreDropped() {
        let yaml = ModelSourcesStore.gatewayYAML(sources: [source(extraKeys: ["", "id.secret", " id.secret "])])
        XCTAssertEqual(yaml.components(separatedBy: "- api-key:").count - 1, 1, yaml)
    }

    func testExtrasAloneEnableTheProvider() {
        let yaml = ModelSourcesStore.gatewayYAML(sources: [source(apiKey: "", extraKeys: ["id.secret-extra"])])
        XCTAssertTrue(yaml.contains("    - name: \"zai\"\n"), yaml)
        XCTAssertTrue(yaml.contains("        - api-key: \"id.secret-extra\"\n"), yaml)
    }

    func testSingleKeyKeepsTheOldShape() {
        let yaml = ModelSourcesStore.gatewayYAML(sources: [source()])
        XCTAssertEqual(yaml.components(separatedBy: "- api-key:").count - 1, 1, yaml)
        XCTAssertTrue(yaml.contains("      keys:\n        - api-key: \"id.secret\"\n      models:\n"), yaml)
    }

    func testKeyPoolTrimsAndDeduplicates() {
        let pooled = source(extraKeys: [" a ", "a", "", "b"]).keyPool
        XCTAssertEqual(pooled, ["id.secret", "a", "b"])
        XCTAssertEqual(source(apiKey: "   ").keyPool, [])
    }
}
