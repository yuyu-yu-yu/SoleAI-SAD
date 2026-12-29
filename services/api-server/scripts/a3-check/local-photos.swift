import Foundation
import Vision
// Original images and feature vectors stay local. This only generates data
// for a same-source sanity check, never semantic relevance labels.
let photos = ["sample2.jpg", "sample3.jpg", "sample5.jpg", "user_image_sample(1).jpg"]
let extras = (1...4).map { "archive/mock-assets/mobile-flutter/products/figma_product_\($0).jpg" }
let root = URL(fileURLWithPath:CommandLine.arguments[1])
func features(_ file:String, _ roi:Double) throws -> [Float] {
    let req = VNGenerateImageFeaturePrintRequest()
    req.revision = VNGenerateImageFeaturePrintRequestRevision2
    req.imageCropAndScaleOption = .scaleFit
    let border = (1 - roi) / 2
    req.regionOfInterest = CGRect(x:border,y:border,width:roi,height:roi)
    try VNImageRequestHandler(url:root.appendingPathComponent(file),options:[:]).perform([req])
    guard let r = req.results?.first as? VNFeaturePrintObservation, r.elementType == .float else { throw NSError(domain:"No float descriptor",code:1) }
    return r.data.withUnsafeBytes { Array($0.bindMemory(to:Float.self)) }
}
var rows = [[String:Any]]()
for (index,path) in (photos+extras).enumerated() {
    let sideLengths = index < photos.count ? [1.0,0.8,0.6] : [1.0]
    for side in sideLengths {
        rows.append(["id": "P\(index+1)", "roi":side,"v":try features(path, side)])
    }
}
try JSONSerialization.data(withJSONObject:rows).write(to: URL(fileURLWithPath:CommandLine.arguments[2]))
