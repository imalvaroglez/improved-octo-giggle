import Foundation
import Darwin

func isPermissionError(_ error: NSError) -> Bool {
    if error.domain == NSCocoaErrorDomain &&
        [CocoaError.fileReadNoPermission.rawValue, CocoaError.fileWriteNoPermission.rawValue].contains(error.code) {
        return true
    }
    if error.domain == NSPOSIXErrorDomain && [Int(EACCES), Int(EPERM)].contains(error.code) {
        return true
    }
    guard let underlying = error.userInfo[NSUnderlyingErrorKey] as? NSError else { return false }
    return isPermissionError(underlying)
}

func evidence(for url: URL) throws -> (String, Bool?) {
    let values = try url.resourceValues(forKeys: [
        .isUbiquitousItemKey, .ubiquitousItemIsUploadedKey, .ubiquitousItemIsUploadingKey,
        .ubiquitousItemUploadingErrorKey, .ubiquitousItemDownloadingStatusKey,
        .ubiquitousItemHasUnresolvedConflictsKey, .ubiquitousItemIsExcludedFromSyncKey
    ])
    let local = values.ubiquitousItemDownloadingStatus.map { $0 == .current }
    if let error = values.ubiquitousItemUploadingError {
        return (isPermissionError(error) ? "permission" : "failed", local)
    }
    if values.ubiquitousItemHasUnresolvedConflicts == true || values.ubiquitousItemIsExcludedFromSync == true {
        return ("failed", local)
    }
    guard values.isUbiquitousItem == true else { return ("inconclusive", local) }
    if values.ubiquitousItemIsUploading == true || values.ubiquitousItemIsUploaded == false {
        return ("pending", local)
    }
    if values.ubiquitousItemIsUploaded == true && values.ubiquitousItemIsUploading == false {
        return ("uploaded", local)
    }
    return ("inconclusive", local)
}

var result: (String, Bool?) = ("inconclusive", nil)
if CommandLine.arguments.count == 2 {
    do {
        result = try evidence(for: URL(fileURLWithPath: CommandLine.arguments[1]))
    } catch {
        if isPermissionError(error as NSError) { result = ("permission", nil) }
    }
}
let local = result.1.map { $0 ? "true" : "false" } ?? "null"
print("{\"cloud\":\"\(result.0)\",\"locallyCurrent\":\(local)}")
