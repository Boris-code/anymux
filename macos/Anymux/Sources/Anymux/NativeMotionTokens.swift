import Foundation
import QuartzCore

enum NativeMotionTokens {
    static func defaultTimingFunction() -> CAMediaTimingFunction {
        CAMediaTimingFunction(controlPoints: 0.32, 0.72, 0.0, 1.0)
    }

    static func transformAnimation(
        from: CATransform3D,
        to: CATransform3D,
        duration: TimeInterval,
        spring: NativeTerminalBridgePolicy.NativeTerminalSpring?
    ) -> CAPropertyAnimation {
        if let spring {
            let animation = CASpringAnimation(keyPath: "transform")
            animation.mass = spring.mass
            animation.stiffness = spring.stiffness
            animation.damping = spring.damping
            animation.initialVelocity = 0
            animation.duration = duration
            animation.fromValue = NSValue(caTransform3D: from)
            animation.toValue = NSValue(caTransform3D: to)
            return animation
        }
        let animation = CABasicAnimation(keyPath: "transform")
        animation.timingFunction = defaultTimingFunction()
        animation.duration = duration
        animation.fromValue = NSValue(caTransform3D: from)
        animation.toValue = NSValue(caTransform3D: to)
        return animation
    }

    static func opacityAnimation(from: Float, to: Float, duration: TimeInterval) -> CABasicAnimation {
        let animation = CABasicAnimation(keyPath: "opacity")
        animation.timingFunction = defaultTimingFunction()
        animation.duration = duration
        animation.fromValue = from
        animation.toValue = to
        return animation
    }

    static func animationGroup(animations: [CAAnimation], duration: TimeInterval) -> CAAnimationGroup {
        let group = CAAnimationGroup()
        group.isRemovedOnCompletion = true
        group.duration = duration
        group.animations = animations
        return group
    }
}
